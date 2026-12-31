package local.workspace.delivery;

import com.fasterxml.jackson.databind.ObjectMapper;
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
@RequestMapping("/api/diagnostics/events")
@ConditionalOnProperty(name="delivery.jdbc-url")
class EventOperations {
    private final DeliveryDatabase data;
    private final EventMonitor monitor;
    private final BriefQueue queue;
    private final ObjectMapper json;
    private final NotificationEvents notices;
    private final Notifications inbox;
    private final GitLabTodoEvents todos;
    private final GitLabTodos gitlab;
    private final RepositorySync sync;
    private final BatchEvents batches;
    private final ProjectRepositories repositories;
    private final BriefJobs briefs;
    private final KeywordEvents keywords;
    private final String readKey,writeKey,group;

    EventOperations(DeliveryDatabase data,EventMonitor monitor,BriefQueue queue,ObjectMapper json,
                    NotificationEvents notices,Notifications inbox,GitLabTodoEvents todos,GitLabTodos gitlab,
                    RepositorySync sync,BatchEvents batches,ProjectRepositories repositories,BriefJobs briefs,KeywordEvents keywords,
                    @Value("${manual.model.ops-key:}") String readKey,
                    @Value("${workbench.replay-key:}") String writeKey,
                    @Value("${brief.group:WorkbenchBriefActivation}") String group) {
        this.todos=todos;
        this.gitlab=gitlab;
        this.sync=sync;
        this.batches=batches;
        this.repositories=repositories;
        this.briefs=briefs;
        this.keywords=keywords;
        this.data=data;
        this.monitor=monitor;
        this.queue=queue;
        this.json=json;
        this.notices=notices;
        this.inbox=inbox;
        this.readKey=readKey;
        this.writeKey=writeKey;
        this.group=group;
    }

    private void require(String secret,String supplied,HttpServletResponse response) {
        response.setHeader("Cache-Control","no-store");
        if(secret.length()<32 || !MessageDigest.isEqual(secret.getBytes(StandardCharsets.UTF_8),
                supplied.getBytes(StandardCharsets.UTF_8))) throw new ResponseStatusException(FORBIDDEN);
    }

    @GetMapping
    EventMonitor.Report report(@RequestHeader(value="X-Diagnostic-Key",defaultValue="") String key,
            @RequestParam(required=false) String eventId,@RequestParam(required=false) String traceId,
            @RequestParam(required=false) String jobId,@RequestParam(required=false) String type,
            @RequestParam(required=false) String phase,HttpServletResponse response) {
        require(readKey,key,response);
        return monitor.report(eventId,type,traceId,jobId,phase);
    }

    record Request(String eventId,String traceId) {}
    record Result(String outcome) {}

    @PostMapping("/replay")
    Result replay(@RequestHeader(value="X-Diagnostic-Key",defaultValue="") String key,
                  @RequestHeader(value="X-Replay-Key",defaultValue="") String write,
                  @RequestBody Request request,HttpServletResponse response) {
        require(readKey,key,response);
        require(writeKey,write,response);
        if(readKey.equals(writeKey)) throw new ResponseStatusException(FORBIDDEN);
        if(!EventMonitor.valid(request.eventId) || !EventMonitor.valid(request.traceId))
            throw new ResponseStatusException(BAD_REQUEST);
        try {
            return data.tx.execute(tx->{
                var rows=data.db.queryForList("""
                    select event_type from event_operations where event_id=? and trace_id=?
                    """,String.class,request.eventId,request.traceId);
                if(rows.size()!=1) reject();
                String outcome=apply(rows.get(0),request.eventId);
                audit(request,outcome);
                return new Result(outcome);
            });
        } catch(ResponseStatusException denied) {
            // Attribute a mismatched request to the trusted original, not the supplied trace.
            var traces=data.db.queryForList("select trace_id from event_operations where event_id=?",
                String.class,request.eventId);
            audit(new Request(request.eventId,traces.size()==1?traces.get(0):request.eventId),"rejected");
            throw new ResponseStatusException(CONFLICT);
        }
    }

    private void audit(Request request,String outcome) {
        data.db.update("""
            insert into event_replay_audit(audit_id,event_id,trace_id,decided_at,outcome) values(?,?,?,?,?)
            """,UUID.randomUUID().toString(),request.eventId,request.traceId,System.currentTimeMillis(),outcome);
    }

    private static void reject() {throw new ResponseStatusException(CONFLICT);}

    private String apply(String type,String id) {
        return switch(type) {
            case NotificationEvents.TAG -> notification(id);
            case GitLabTodoEvents.TAG -> duty(id);
            case BatchEvents.TAG -> batch(id);
            case "BriefRequested" -> brief(id);
            case KeywordEvents.TAG -> keyword(id);
            default -> throw new ResponseStatusException(CONFLICT);
        };
    }

    private String duplicate(String id,String suffix) {
        monitor.delivery(id,group+suffix,true,false);
        return "duplicate";
    }

    // Delivery notices have a business revision in addition to their transport ID.
    private void checkTask(String id,String kind,String key,String action) {
        var rows=data.db.queryForList("""
            select t.responsibility_version,d.plan_version,c.cycle,c.action,c.resolved,
                (select max(s.revision) from delivery_task_snapshot s where s.task=t.id) as revision
            from delivery_task t left join delivery_duty d on d.task=t.id
            left join delivery_duty_cycle c on c.task=t.id and c.cycle=(
                select max(h.cycle) from delivery_duty_cycle h where h.task=t.id)
            where t.id=? and not t.completed and t.cancellation_reason is null and t.draft_version is null
            """,id);
        if(rows.isEmpty()) reject();
        var task=rows.get(0);
        String term=task.get("responsibility_version").toString();
        boolean valid=switch(kind) {
            case "owner" -> key.equals(term);
            case "duty" -> key.equals(String.valueOf(task.get("plan_version"))) && !Boolean.TRUE.equals(task.get("resolved"));
            case "report" -> "due".equals(action)
                ? "blocked".equals(task.get("action")) && key.equals("due/"+term+"/"+task.get("plan_version")+"/"+task.get("cycle"))
                : action.equals(task.get("action")) && key.equals(term+"/"+task.get("revision"));
            case "vacant" -> Boolean.TRUE.equals(data.db.queryForObject("""
                select exists(select 1 from delivery_task t left join delivery_duty d on d.task=t.id
                where t.id=? and (not exists(select 1 from delivery_member m where m.project=t.project and m.account=t.owner_account and m.accepted)
                    or (d.assignee is not null and not exists(select 1 from delivery_member m
                         where m.project=t.project and m.account=d.assignee and m.accepted))))
                """,Boolean.class,id));
            default -> false;
        };
        if(!valid) reject();
    }

    private String notification(String id) {
        var rows=data.db.queryForList("""
            select account,received_at,project,kind,source_id,business_key,action from workbench_notice where event_id=? for update
            """,id);
        if(rows.isEmpty()) reject();
        var notice=rows.get(0);
        String account=(String)notice.get("account");
        String kind=(String)notice.get("kind"),source=(String)notice.get("source_id");
        String key=(String)notice.get("business_key"),action=(String)notice.get("action");
        if(!"watch".equals(kind) && !"gitlab".equals(kind)) checkTask(source,kind,key,action);
        if("gitlab".equals(kind) || "issue".equals(action)) {
            var projects=data.db.queryForList("""
                select repository_id from workbench_gitlab_source where source_id=? and account=? and project=?
                and (?='gitlab' or updated_at=?)
                """,Long.class,source,account,notice.get("project"),kind,key);
            if(projects.isEmpty() || sync.verified((String)notice.get("project"),account,projects.get(0))==null) reject();
        }
        boolean duplicate=notice.get("received_at")!=null;
        // Use the original receipt transaction. Authorization is checked before the result
        // can commit, so a failed verification rolls back both activation and deduplication.
        if(!duplicate) queue.consume(NotificationEvents.TAG,group+"Notice",json.valueToTree(notices.event(id)));
        if(inbox.visible(account).stream().noneMatch(item->item.ids().contains(id))) reject();
        return duplicate?duplicate(id,"Notice"):"replayed";
    }

    private String duty(String id) {
        var entries=data.db.queryForList("""
            select source_id,cycle,received_at from gitlab_todo_outbox where event_id=? for update
            """,id);
        if(entries.isEmpty()) reject();
        var entry=entries.get(0);
        String source=(String)entry.get("source_id");
        var active=data.db.queryForList("""
            select s.project,s.account,s.repository_id from workbench_gitlab_source s
            join workbench_gitlab_cycle c on s.source_id=c.source_id
            where c.event_id=? and s.known and not c.closed and s.source_id=? and c.cycle=?
            and not exists(select 1 from workbench_gitlab_cycle newer where newer.source_id=c.source_id and newer.cycle>c.cycle)
            """,id,source,entry.get("cycle"));
        if(active.isEmpty()) reject();
        var current=active.get(0);
        String project=(String)current.get("project"),account=(String)current.get("account");
        if(sync.verified(project,account,(Long)current.get("repository_id"))==null) reject();
        boolean duplicate=entry.get("received_at")!=null;
        if(!duplicate) queue.consume(GitLabTodoEvents.TAG,group+"GitLabTodo",json.valueToTree(todos.event(id)));
        var items=new ArrayList<WorkbenchTodos.Item>();
        gitlab.append(items,account,project,java.time.Instant.now(),java.time.ZoneId.of("Asia/Shanghai"));
        if(items.stream().noneMatch(i->!i.closed() && source.equals(i.task()) && entry.get("cycle").equals(i.cycle()))) reject();
        return duplicate?duplicate(id,"GitLabTodo"):"replayed";
    }

    private String batch(String id) {
        var rows=data.db.queryForList("""
            select job_id,account,project,state,requested_at from work_batch where event_id=? for update
            """,id);
        if(rows.isEmpty()) reject();
        var row=rows.get(0);
        String job=(String)row.get("job_id"),account=(String)row.get("account"),project=(String)row.get("project");
        if("cancelled".equals(row.get("state"))) reject();
        int count=data.db.queryForObject("select count(*) from work_batch_item where job_id=?",Integer.class,job);
        if(count==0) reject();
        if(project==null) {
            int current=data.db.queryForObject("""
                select count(*) from work_batch_item i join manual_version v on cast(v.id as varchar(36))=i.target
                join project_manual p on p.id=v.project_id and p.owner=?
                where i.job_id=? and not v.archived and not exists (select 1 from manual_version newer
                    where newer.project_id=p.id and newer.version_number>v.version_number)
                """,Integer.class,account,job);
            if(current!=count) reject();
        } else if(repositories.snapshot(project,account,false).batches().stream()
                .noneMatch(b->job.equals(b.id()) && b.items().size()==count)) reject();
        if(!"pending".equals(row.get("state"))) {
            if(!received("work_batch_received",id)) reject();
            return duplicate(id,"Batch");
        }
        if((Long)row.get("requested_at")<=System.currentTimeMillis()-86_400_000) reject();
        queue.consume(BatchEvents.TAG,group+"Batch",json.valueToTree(batches.event(id)));
        return "replayed";
    }

    private boolean received(String table,String id) {
        return data.db.queryForObject("select exists(select 1 from "+table+" where event_id=?)",Boolean.class,id);
    }

    private String brief(String id) {
        var original=queue.event(id);
        if(original==null || original.contract()!=1 || !"BriefRequested".equals(original.type())) reject();
        var rows=data.db.queryForList("""
            select account,state from brief_job where job_id=? and not cancelled for update
            """,original.jobId());
        if(rows.isEmpty()) reject();
        String state=briefs.get((String)rows.get(0).get("account"),original.jobId()).state();
        if("stale".equals(state) || "cancelled".equals(state)) reject();
        if(received("brief_received",id)) return duplicate(id,"");
        if("dead".equals(state)) {
            if(data.db.update("update brief_job set state='pending' where job_id=? and state='dead' and not cancelled",
                original.jobId())!=1) reject();
        } else if(!Set.of("pending","delayed").contains(state)) reject();
        queue.consume("BriefRequested",group,json.valueToTree(original));
        return "replayed";
    }

    private String keyword(String id) {
        if(!keywords.enabled()) reject();
        var rows=data.db.queryForList("""
            select document,version_number,generation,occurred_at,received_at from keyword_outbox
            where event_id=? and not obsolete for update
            """,id);
        if(rows.isEmpty()) reject();
        var row=rows.get(0);
        if(row.get("received_at")!=null) return duplicate(id,"Keyword");
        // The normal worker re-reads the current version, including withdrawal tombstones.
        var event=new KeywordEvents.Event(id,KeywordEvents.TAG,1,(String)row.get("document"),
            (Integer)row.get("version_number"),(Long)row.get("generation"),(Long)row.get("occurred_at"),id);
        queue.consume(KeywordEvents.TAG,group+"Keyword",json.valueToTree(event));
        return "replayed";
    }
}
