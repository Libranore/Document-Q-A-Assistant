package local.workspace.delivery;

import java.nio.file.Path;
import java.util.*;
import java.util.stream.Collectors;
import org.slf4j.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.dao.DataAccessException;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import static local.workspace.delivery.ApprovalHistory.*;
import static local.workspace.delivery.EvidenceSearch.*;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
final class SemanticIndex {
    private static final Logger log=LoggerFactory.getLogger(SemanticIndex.class);
    private final DeliveryDatabase data;
    private final SemanticMapper mapper;
    private final Embedding model;
    private final String space;
    private final boolean active;
    private final int size;

    SemanticIndex(DeliveryDatabase data,SemanticMapper mapper,
                  @Value("${semantic.model-file:}") String file,
                  @Value("${semantic.active-space:}") String requested,
                  @Value("${semantic.chunk-size:384}") int size) {
        this.data=data;
        this.mapper=mapper;
        this.size=size;
        Embedding local=null;
        if(data.postgres && !file.isBlank()) {
            try {
                if(size<64 || size>SemanticChunks.CHILD) throw new IllegalArgumentException();
                local=Embedding.local(Path.of(file));
            } catch(java.io.IOException | RuntimeException invalid) {
                log.warn("本地语义配置不可用，保留原检索");
            }
        }
        model=local;
        space=model==null?"":model.space()+"-"+SemanticChunks.STRATEGY+"-"+size;
        active=model!=null && space.equals(requested);
        if(model!=null) log.info("语义索引空间 {}，允许读取 {}",space,active);
    }

    String space() {return space;}
    String target(String slot) {return slot.equals("v1")?space:space+"-v2";}
    boolean enabled() {return active;}
    String config() {return active?CONFIG+"+semantic/"+space:CONFIG;}

    private record Pending(String event,String body) {}
    private record Row(int start,int end,String vector) {}

    // Observe publication generations independently of the keyword broker and its acknowledgements.
    @Scheduled(fixedDelay=1500)
    void build() {
        if(!data.postgres) return;
        try {
            data.db.update("""
                delete from semantic_build b using keyword_outbox k
                where b.event_id=k.event_id and k.obsolete
                """);
            if(model==null) return;
            String space=target(IndexRollout.active(data));
            var pending=data.db.query("""
                select k.event_id,v.body from keyword_outbox k
                join delivery_document d on d.id=k.document and d.project=k.project
                join delivery_document_version v on v.document=k.document and v.number=k.version_number
                where not k.obsolete and not v.withdrawn and not exists
                    (select 1 from semantic_build b where b.space_id=? and b.event_id=k.event_id)
                order by k.occurred_at limit 4
                """,(r,i)->new Pending(r.getString(1),r.getString(2)),space);
            for(var item:pending) publish(space,item.event,item.body,false);
        } catch(DataAccessException unavailable) {
            log.warn("语义索引未完成，稍后重试");
        }
    }

    void publish(String space,String event,String body,boolean rebuild) {
        var rows=new ArrayList<Row>();
        var chunks=SemanticChunks.split(body,size);
        for(var chunk:chunks) model.vector(chunk.text(body))
            .ifPresent(vector->rows.add(new Row(chunk.start(),chunk.end(),vector)));
        String digest=digest(body);
        data.tx.executeWithoutResult(status->{
            var locked=data.db.queryForList("""
                select event_id from keyword_outbox where event_id=? and not obsolete for update
                """,String.class,event);
            if(locked.isEmpty()) return;
            if(rebuild) data.db.update("delete from semantic_build where space_id=? and event_id=?",space,event);
            if(mapper.begin(space,event,digest,!chunks.isEmpty())==0) return;
            for(var row:rows) mapper.insert(space,event,row.start,row.end,row.vector);
        });
    }

    record Result(List<Hit> hits,String notice) {}
    private record Match(int start,int end,double score) {}
    private static final Result UNAVAILABLE=new Result(List.of(),"语义索引未就绪，已保留原检索。");

    Result locate(String slot,String question,DecisionInquiry.Plan plan,List<Document> docs,CandidateSearch.Scope scope) {
        var empty=new Result(List.of(),"");
        if(!active || QuickLookup.quick(question) || QuickLookup.analysis(question)) return empty;
        String space=target(slot);
        var query=model.vector(question);
        if(query.isEmpty()) return empty;
        String env=plan.scope().isBlank()?environment(question):plan.scope();
        var hits=new ArrayList<Hit>();
        int checked=0;
        try {
            for(var doc:docs) {
                QuestionTools.checkDeadline();
                var ref=doc.ref();
                if(ref.kind()!=SourceKind.SHARED || ref.start()!=null ||
                    scope.filters().strict() && !scope.filters().selected(ref)) continue;
                if(++checked>16) return UNAVAILABLE;
                var chunks=SemanticChunks.split(doc.text(),size);
                String starts=chunks.stream().filter(c->c.allowed(doc,env))
                    .map(c->Integer.toString(c.start())).collect(Collectors.joining(","));
                if(chunks.isEmpty()) return UNAVAILABLE;
                if(starts.isEmpty()) continue;
                // A ready document with no in-vocabulary terms still has a build receipt.
                var matches=data.db.query("""
                    select coalesce(c.begin_at,-1),c.end_at,1-(c.embedding <=> cast(? as vector)) as score
                    from semantic_build b join keyword_outbox k on b.event_id=k.event_id
                    left join semantic_chunk c on c.space_id=b.space_id and c.event_id=b.event_id
                        and c.begin_at=any(string_to_array(?,',')::integer[])
                    where b.space_id=? and b.complete and b.body_digest=? and not k.obsolete
                        and k.project=? and k.document=? and k.version_number=?
                    order by score desc nulls last,c.begin_at limit 1
                    """,(r,i)->new Match(r.getInt(1),r.getInt(2),r.getDouble(3)),
                    query.get(),starts,space,digest(doc.text()),scope.project(),ref.blob(),ref.sourceNumber());
                if(matches.isEmpty()) return UNAVAILABLE;
                var best=matches.get(0);
                if(best.start<0 || !Double.isFinite(best.score) || best.score<0.55) continue;
                for(int i=0;i<chunks.size();i++) {
                    var chunk=chunks.get(i);
                    if(chunk.start()==best.start && chunk.end()==best.end && chunk.allowed(doc,env)) {
                        hits.add(new Hit(SemanticChunks.expand(doc,chunks,i,env),best.score,List.of()));
                        break;
                    }
                }
            }
        } catch(DataAccessException unavailable) {return UNAVAILABLE;}
        hits.sort(Comparator.comparingDouble(Hit::score).reversed());
        if("prefer".equals(scope.filters().mode())) hits.sort(Comparator.comparing(h->!scope.filters().selected(h.document().ref())));
        return new Result(hits.stream().limit(6).toList(),"");
    }
}
