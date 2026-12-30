package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import java.time.Instant;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;
import static local.workspace.delivery.DeliveryTasks.Status;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
@RequestMapping("/api/workbench")
class WorkbenchSummary {
    private final DeliveryDatabase data;
    private final PrivateProjects projects;
    private final RepositorySync sync;
    private final SummaryEvidence evidenceReader;

    private final TodoVerifications verifications;

    WorkbenchSummary(DeliveryDatabase data,PrivateProjects projects,RepositorySync sync,SummaryEvidence evidenceReader,
                     TodoVerifications verifications) {
        this.verifications=verifications;
        this.evidenceReader=evidenceReader;
        this.data=data;
        this.projects=projects;
        this.sync=sync;
    }

    record Item(String projectId,String taskId,String owner,Status state,String at,String reason,String nextAction) {}
    record Tasks(String coverage,long count,List<Item> items,String nextCursor) {}
    record Evidence(String coverage,List<Source> items) {}
    record Source(String repository,int mr,String sha,String at,String accessKey) {}
    record Sections(Tasks tasks,Evidence evidence) {}
    record Result(String asOf,String factsRevision,Sections sections,String accessRevision) {}
    record Access(String accessRevision,boolean confirmationCurrent) {}

    // Used only by an open drawer. Never refresh GitLab or the report on a timer.
    @GetMapping("/projects/{project}/tasks/{task}/summary/access")
    Access access(@PathVariable String project,@PathVariable String task,HttpServletRequest request,
                  @RequestHeader(name="X-Preview-Sources",required=false) List<String> shown) {
        String account=Accounts.current(request);
        projects.require(project,account);
        if(shown!=null) evidenceReader.requireSources(project,account,shown);
        String proof=request.getHeader("X-Todo-Verification");
        boolean current=proof==null || verifications.current(new TodoVerifications.Key(account,project,task),
            (String)request.getSession(false).getAttribute("generation"),proof,data,sync);
        return new Access(accessRevision(account,project,task),current);
    }

    private String accessRevision(String account,String project,String task) {
        var status=data.db.query("""
            select completed,draft_version,cancellation_reason is not null,owner_account
            from delivery_task where project=? and id=?
            """,(r,i)->List.of(DeliveryTasks.state(r.getBoolean(1),r.getObject(2,Integer.class),r.getBoolean(3)),
                r.getString(4)),project,task);
        if(status.isEmpty()) throw new ResponseStatusException(NOT_FOUND);
        return EvidenceSearch.digest(sync.encode(List.of(account,project,task,sync.personal.readVersion(account),status)));
    }

    @GetMapping("/overview")
    Result overview(@RequestParam(required=false) String project,@RequestParam(required=false) String cursor,
                    HttpServletRequest request) {
        return read(project,null,cursor,request);
    }

    @GetMapping("/projects/{project}/tasks/{task}/summary")
    Result summary(@PathVariable String project,@PathVariable String task,HttpServletRequest request) {
        return read(project,task,null,request);
    }

    // Reuse delivery state, never the report engine, row locks or another reader's snapshot.
    private Result read(String project,String task,String cursor,HttpServletRequest request) {
        String account=Accounts.current(request);
        String asOf=Instant.now().toString();
        if(project!=null) projects.require(project,account);
        String access=task==null?null:accessRevision(account,project,task);
        String scope=project==null?"t.owner_account=?":"t.project=?";
        var args=new ArrayList<Object>(List.of(account,project==null?account:project));
        if(task!=null) {
            scope+=" and t.id=?";
            args.add(task);
        }
        String partition=EvidenceSearch.digest(sync.encode(List.of(account,scope,args,request.getSession(false).getAttribute("generation"))));
        String after="";
        if(cursor!=null) {
            if(!cursor.matches("[a-f0-9-]{36}\\.[a-f0-9]{64}") ||
                !cursor.substring(37).equals(EvidenceSearch.digest(partition+cursor.substring(0,36))))
                throw new ResponseStatusException(BAD_REQUEST);
            after=cursor.substring(0,36);
        }
        args.add(after);
        String query="""
            select * from (
            select t.project,t.id,t.owner_account,t.completed,t.draft_version,t.cancellation_reason is not null as cancelled,
              (select e.occurred from delivery_task_event e where e.task=t.id order by seq desc limit 1) as occurred,
              count(*) over() as total
            from delivery_task t join delivery_member m on m.project=t.project
            where m.account=? and m.accepted=true and
            """+scope+") visible where id>? order by id limit 51";
        var tasks=data.db.query(query,rs->{
            var items=new ArrayList<Item>();
            long count=0;
            while(rs.next()) {
                var state=DeliveryTasks.state(rs.getBoolean(4),rs.getObject(5,Integer.class),rs.getBoolean(6));
                String reason=switch(state) {
                    case DRAFT -> "尚未开始核对";
                    case IN_PROGRESS -> "证据及版本需以完整报告为准";
                    case COMPLETED -> "负责人已确认交付";
                    case CANCELLED -> "核对已取消";
                };
                items.add(new Item(rs.getString(1),rs.getString(2),rs.getString(3),state,rs.getString(7),reason,
                    state==Status.DRAFT?"核对草稿范围":"前往项目资料与交付查看详情"));
                count=rs.getLong(8);
            }
            String next=null;
            if(items.size()>50) {
                items.remove(50);
                String last=items.get(49).taskId();
                next=last+"."+EvidenceSearch.digest(partition+last);
            }
            return new Tasks("complete",count,items,next);
        },args.toArray());
        if(task!=null && tasks.items.isEmpty()) throw new ResponseStatusException(NOT_FOUND);
        var evidence=new Evidence("unknown",List.of());
        if(task!=null) {
            var item=tasks.items.get(0);
            // Terminal reports freeze their versions. Live GitLab results cannot
            // establish historical evidence, so only return shared local facts.
            if(item.state==Status.IN_PROGRESS) {
                var findings=evidenceReader.read(project,task,account);
                evidence=findings.evidence();
                tasks.items.set(0,new Item(project,task,item.owner,item.state,item.at,findings.reason(),findings.nextAction()));
            }
            if(!access.equals(accessRevision(account,project,task))) throw new ResponseStatusException(CONFLICT);
        }
        var sections=new Sections(tasks,evidence);
        if(project!=null) projects.require(project,account);
        else if(!tasks.items.isEmpty()) {
            var joined=data.db.queryForList("select project from delivery_member where account=? and accepted=true",String.class,account);
            if(tasks.items.stream().anyMatch(item->!joined.contains(item.projectId))) throw new ResponseStatusException(CONFLICT);
        }
        return new Result(asOf,EvidenceSearch.digest(sync.encode(List.of(account,scope,args,sections))),sections,access);
    }
}
