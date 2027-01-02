package local.workspace.delivery;

import jakarta.servlet.http.HttpServletResponse;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@RequestMapping("/api/diagnostics/index")
@ConditionalOnProperty(name="delivery.jdbc-url")
final class IndexRollout {
    private final DeliveryDatabase data;
    private final KeywordIndex keywords;
    private final SemanticIndex semantic;
    private final String key;

    IndexRollout(DeliveryDatabase data,KeywordIndex keywords,SemanticIndex semantic,
                 @Value("${index.rebuild-key:}") String key) {
        this.data=data;
        this.keywords=keywords;
        this.semantic=semantic;
        this.key=key;
    }

    @ModelAttribute
    void authorize(@RequestHeader(value="X-Index-Key",defaultValue="") String supplied,HttpServletResponse response) {
        response.setHeader("Cache-Control","no-store");
        if(key.length()<32 || !MessageDigest.isEqual(key.getBytes(StandardCharsets.UTF_8),supplied.getBytes(StandardCharsets.UTF_8)))
            throw new ResponseStatusException(FORBIDDEN);
        if(!data.postgres || !keywords.enabled() || semantic.space().isEmpty())
            throw new ResponseStatusException(SERVICE_UNAVAILABLE);
    }

    static String active(DeliveryDatabase data) {
        if(!data.postgres) return "v1";
        return data.db.queryForObject("select active_slot from search_rollout where singleton=1",String.class);
    }

    record Source(String event,String project,String document,int version,long generation,String body) {}
    record Command(Long expected) {}
    record State(long revision,String active,String staging,String space,Long startedAt,Long activatedAt,
                 long pending,long indexed,long removed,long cpuMs,long heapBytes) {}

    @GetMapping
    State status() {
        return data.db.queryForObject("""
            select s.revision,s.active_slot,s.staged_slot,s.staged_space,s.started_at,s.activated_at,
                count(k.event_id)-count(r.event_id),count(r.event_id),count(case when r.removed then 1 end)
            from search_rollout s left join keyword_outbox k on not k.obsolete
            left join search_receipt r on r.event_id=k.event_id and r.revision=s.revision
            where s.singleton=1 group by s.singleton
            """,(r,i)->new State(r.getLong(1),r.getString(2),r.getString(3),r.getString(4),
                r.getObject(5,Long.class),r.getObject(6,Long.class),r.getLong(7),r.getLong(8),r.getLong(9),
                ProcessHandle.current().info().totalCpuDuration().map(java.time.Duration::toMillis).orElse(-1L),
                java.lang.management.ManagementFactory.getMemoryMXBean().getHeapMemoryUsage().getUsed()));
    }

    @PostMapping("/start")
    State start(@RequestBody Command command) {
        return data.tx.execute(tx->{
            if(data.db.update("""
                update search_rollout set revision=revision+1,started_at=?,staged_space=?,
                    staged_slot=case active_slot when 'v1' then 'v2' else 'v1' end
                where revision=? and staged_slot is null
                """,System.currentTimeMillis(),semantic.space(),command.expected)!=1)
                throw new ResponseStatusException(CONFLICT);
            data.db.update("delete from search_receipt");
            return status();
        });
    }

    private State requireStage(Command command) {
        var row=status();
        if(!Objects.equals(command.expected,row.revision) || row.staging==null || !semantic.space().equals(row.space))
            throw new ResponseStatusException(CONFLICT);
        return row;
    }

    // Only published project versions and explicit shares have a source event.
    // A withdrawal remains addressable until its empty document is in the new slot.
    private List<Source> sources(State state,boolean pending,String after) {
        return data.db.query("""
            select k.event_id,k.project,k.document,k.version_number,k.generation,
                case when not v.withdrawn then v.body end
            from keyword_outbox k join delivery_document d on d.id=k.document and d.project=k.project
            join delivery_document_version v on v.document=k.document and v.number=k.version_number
            left join search_receipt r on r.event_id=k.event_id and r.revision=?
            where not k.obsolete and k.event_id>? and (not ? or r.event_id is null)
            order by k.event_id limit 16
            """,(r,i)->new Source(r.getString(1),r.getString(2),r.getString(3),r.getInt(4),r.getLong(5),r.getString(6)),
            state.revision,after,pending);
    }

    // Compare the pgvector values as well as the receipt. Missing or changed rows block activation.
    private String vectorDigest(String slot,Source source) {
        if(source.body==null) return null;
        return data.db.queryForObject("""
            select md5(coalesce(string_agg(c.begin_at || ':' || c.end_at || ':' || c.embedding::text,
                ',' order by c.begin_at),''))
            from semantic_build b left join semantic_chunk c on b.event_id=c.event_id and b.space_id=c.space_id
            where b.space_id=? and b.event_id=? and b.complete and b.body_digest=?
            group by b.event_id
            """,String.class,semantic.target(slot),source.event,EvidenceSearch.digest(source.body));
    }

    @PostMapping("/abort")
    State abort(@RequestBody Command command) {
        return data.tx.execute(tx->{
            if(data.db.update("""
                update search_rollout set revision=revision+1,staged_slot=null,staged_space=null,started_at=null
                where revision=? and staged_slot is not null
                """,command.expected)!=1)
                throw new ResponseStatusException(CONFLICT);
            data.db.update("delete from search_receipt");
            return status();
        });
    }

    @PostMapping("/advance")
    State advance(@RequestBody Command command) {
        State state=requireStage(command);
        var page=sources(state,true,"");
        try {
            keywords.initialize(state.staging);
            for(var source:page) {
                keywords.stage(state.staging,source.project,source.document,source.version,source.generation,source.body);
                if(source.body!=null)
                    semantic.publish(semantic.target(state.staging),source.event,source.body,true);
            }
            keywords.refresh(state.staging);
            keywords.verify(state.staging,page);
            for(var source:page) {
                String digest=vectorDigest(state.staging,source);
                data.db.update("""
                    insert into search_receipt(revision,event_id,removed,vector_digest)
                    select s.revision,k.event_id,?,? from search_rollout s join keyword_outbox k on not k.obsolete
                    where s.revision=? and s.staged_slot=? and k.event_id=? on conflict do nothing
                    """,source.body==null,digest,state.revision,state.staging,source.event);
            }
        } catch(Exception error) {
            if(error instanceof InterruptedException) Thread.currentThread().interrupt();
            throw new ResponseStatusException(SERVICE_UNAVAILABLE);
        }
        return requireStage(command);
    }

    @PostMapping("/activate")
    State activate(@RequestBody Command command) {
        State state=requireStage(command);
        if(state.pending!=0) throw new ResponseStatusException(CONFLICT);
        try {
            String cursor="";
            long checked=0;
            keywords.refresh(state.staging);
            while(true) {
                var page=sources(state,false,cursor);
                if(page.isEmpty()) break;
                keywords.verify(state.staging,page);
                for(var source:page) {
                    var receipt=data.db.queryForObject("""
                        select vector_digest from search_receipt where revision=? and event_id=? and removed=?
                        """,String.class,state.revision,source.event,source.body==null);
                    if(!Objects.equals(receipt,vectorDigest(state.staging,source)))
                        throw new IllegalStateException();
                }
                cursor=page.get(page.size()-1).event;
                checked+=page.size();
            }
            if(checked!=state.indexed) throw new IllegalStateException();
        } catch(Exception error) {
            if(error instanceof InterruptedException) Thread.currentThread().interrupt();
            throw new ResponseStatusException(CONFLICT);
        }
        return data.tx.execute(tx->{
            // Serialize only the final pointer move with source commits, never cluster I/O.
            try {
                data.db.execute("lock table keyword_outbox in share mode nowait");
            } catch(org.springframework.dao.CannotAcquireLockException busy) {
                throw new ResponseStatusException(CONFLICT);
            }
            var latest=requireStage(command);
            if(latest.pending!=0 || latest.indexed!=state.indexed || data.db.update("""
                update search_rollout set active_slot=staged_slot,staged_slot=null,activated_at=?
                where revision=? and staged_slot=?
                """,System.currentTimeMillis(),state.revision,state.staging)!=1)
                throw new ResponseStatusException(CONFLICT);
            return status();
        });
    }
}
