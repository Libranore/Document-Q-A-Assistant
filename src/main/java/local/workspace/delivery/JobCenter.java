package local.workspace.delivery;

import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.http.HttpServletRequest;
import java.time.Instant;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
@RequestMapping("/api/workbench/jobs")
class JobCenter {
    private final DeliveryDatabase data;
    private final ProjectQuestions questions;
    private final InquiryRuns runs;
    private final BriefJobs briefs;
    private final PrivateProjects projects;
    private final BatchJobs batches;
    private final PersonalAuthorization personal;
    private final ProjectRepositories repositories;

    JobCenter(DeliveryDatabase data,ProjectQuestions questions,InquiryRuns runs,BriefJobs briefs,PrivateProjects projects,BatchJobs batches,ProjectRepositories repositories,PersonalAuthorization personal) {
        this.personal=personal;
        this.repositories=repositories;
        this.batches=batches;
        this.data=data;
        this.questions=questions;
        this.runs=runs;
        this.briefs=briefs;
        this.projects=projects;
    }

    record Job(String id,String source,String project,Instant requestedAt,String title,String state,
               List<String> completed,String reason,boolean canCancel,boolean canRetry,boolean canResume,
               boolean confirmationRequired,ProjectOverview.Window window,BriefJobs.Topic topic,List<BatchJobs.Item> items,Integer version) {}

    private Job inquiry(String project,ProjectQuestions.HistoryEntry turn,InquiryRuns.Activity activity) {
        var run=activity.run();
        boolean paused=Set.of("paused","confirmation").contains(run.status());
        String state=switch(run.status()) {
            case "confirmation" -> "confirmation";
            case "waiting" -> "queued";
            case "running" -> "running";
            case "stopped" -> "cancelled";
            case "complete" -> activity.partial()?"partial":"success";
            default -> switch(run.reason()) {
                case "模型调用超时","工作进程中断，租约已过期" -> "timeout";
                case "本轮查证预算已用完","等待查证" -> "confirmation";
                default -> "failed";
            };
        };
        String reason=switch(state) {
            case "partial" -> "部分资料未能覆盖，请在原会话核对可见范围。";
            case "queued" -> "等待查证或可用额度。";
            case "running" -> run.pending();
            case "confirmation" -> "请在原会话确认是否继续查证。";
            case "timeout" -> "查证超时，已保留完成的步骤。";
            case "failed" -> run.status().equals("invalid")?InquiryRuns.INVALID:run.reason().equals("模型暂时不可用")?"模型暂时不可用。":"查证中断，请核对范围后继续。";
            default -> "";
        };
        if(run.calls()>0 && (paused || state.equals("cancelled")))
            reason+="已外发的请求可能已计费，请先核对已完成步骤。";
        boolean retry=state.equals("cancelled") && !activity.retried();
        return new Job(turn.id(),"inquiry",project,activity.at(),turn.question(),state,run.completed(),reason,
            paused || state.equals("queued") || state.equals("running"),retry,paused,(retry || paused) && activity.deep(),null,null,List.of(),null);
    }

    private Job brief(BriefJobs.Status job,Instant at) {
        String state=switch(job.state()) {
            case "pending","delayed","waiting","ready" -> "queued";
            case "running" -> "running";
            case "complete" -> "success";
            case "cancelled" -> "cancelled";
            default -> "failed";
        };
        String reason=switch(job.state()) {
            case "delayed" -> "解读延迟，恢复后会自动继续。";
            case "waiting" -> "正在等待可用额度。";
            case "uncertain" -> "外部请求结果不明，可能已计费。请核对后再刷新。";
            case "dead" -> "投递多次失败，请联系管理员。";
            case "failed" -> "暂时无法生成解读。";
            default -> "";
        };
        if(job.billingUncertain() || job.previousBillingUncertain())
            reason="此前的请求结果不明，可能已计费。请回到简报核对。";
        return new Job(job.jobId(),"brief",job.project(),at,job.topic()==BriefJobs.Topic.changes?"简报追问":"AI 简报",
            state,state.equals("success")?List.of("已受理","已生成解读"):List.of("已受理"),reason,
            state.equals("queued") || state.equals("running"),job.canRetry(),false,
            false,job.window(),job.topic(),List.of(),null);
    }

    record Receipt(String id) {}

    private String inquiryProject(String account,String id) {
        var projects=data.db.queryForList("""
            select c.project from delivery_chat c join delivery_inquiry r on c.id=r.chat
            where c.account=? and c.id=?
            """,String.class,account,id);
        if(projects.isEmpty()) return null;
        String project=projects.get(0);
        if(questions.readableTurns(project,account).stream().noneMatch(turn->turn.id().equals(id)))
            throw new ResponseStatusException(NOT_FOUND);
        return project;
    }

    @PostMapping("/{id}/cancel")
    Receipt cancel(@PathVariable String id,@RequestBody(required=false) JsonNode input,HttpServletRequest request) {
        String account=Accounts.current(request);
        if(batch(account,id,input,request,false)) return new Receipt(id);
        String project=inquiryProject(account,id);
        return new Receipt(project==null?briefs.command(account,id,false).jobId():questions.stop(project,id,request).id());
    }

    @PostMapping("/{id}/retry")
    Receipt retry(@PathVariable String id,@RequestBody(required=false) JsonNode input,HttpServletRequest request) {
        String account=Accounts.current(request);
        if(batch(account,id,input,request,true)) return new Receipt(id);
        String project=inquiryProject(account,id);
        return new Receipt(project==null?briefs.command(account,id,true).jobId():questions.retry(project,id,input,request).id());
    }

    private boolean batch(String account,String id,JsonNode input,HttpServletRequest request,boolean retry) {
        var source=data.db.queryForList("select coalesce(project,'') from work_batch where account=? and job_id=?",
            String.class,account,id);
        if(source.isEmpty()) return false;
        String project=source.get(0);
        var visible=project.isEmpty()?batches.documents(account):repositories.snapshot(project,account,false).batches();
        var job=visible.stream().filter(j->j.id().equals(id)).findFirst()
            .orElseThrow(()->new ResponseStatusException(NOT_FOUND));
        if(input==null || !input.path("version").isInt()) throw new ResponseStatusException(PRECONDITION_REQUIRED);
        if(job.version()!=input.get("version").intValue() || !(retry?job.canRetry():job.canCancel()))
            throw new ResponseStatusException(CONFLICT);
        data.tx.executeWithoutResult(tx->{
            if(!project.isEmpty()) projects.require(project,account);
            batches.control(account,job,retry);
            GitLabReadGuard.requireCurrent(request,personal,account);
        });
        return true;
    }

    @PostMapping("/documents")
    @ResponseStatus(ACCEPTED)
    BatchJobs.Receipt documents(@RequestBody List<BatchJobs.Document> input,HttpServletRequest request) {
        return batches.documents(Accounts.current(request),input);
    }

    @GetMapping("/documents")
    List<Job> documents(HttpServletRequest request) {
        return batches.documents(Accounts.current(request));
    }

    @GetMapping
    List<Job> list(HttpServletRequest request) {
        String account=Accounts.current(request);
        var jobs=new ArrayList<Job>();
        var spaces=data.db.queryForList("""
            select distinct c.project from delivery_chat c join delivery_inquiry r on c.id=r.chat
            join delivery_member m on m.project=c.project and m.account=c.account and m.accepted
            where c.account=?
            """,String.class,account);
        for(String project:spaces) {
            var activities=runs.activities(project,account);
            for(var turn:questions.readableTurns(project,account)) {
                var activity=activities.get(turn.id());
                if(activity!=null) jobs.add(inquiry(project,turn,activity));
            }
        }
        record Target(String id,Instant at) {}
        var targets=data.db.query("""
            select j.job_id,j.requested_at from brief_job j join brief_target t on t.job_id=j.job_id where j.account=?
            """,(r,i)->new Target(r.getString(1),Instant.ofEpochMilli(r.getLong(2))),account);
        for(var target:targets) {
            try {
                var job=briefs.get(account,target.id());
                if(!job.state().equals("stale")) jobs.add(brief(job,target.at()));
            } catch(ResponseStatusException denied) {
                if(denied.getStatusCode()!=NOT_FOUND) throw denied;
            }
        }
        var syncSpaces=data.db.queryForList("""
            select distinct j.project from work_batch j join delivery_member m on m.account=j.account and m.project=j.project
            where j.account=? and m.accepted and j.kind='sync'
            """,String.class,account);
        for(String project:syncSpaces) jobs.addAll(repositories.snapshot(project,account,false).batches());
        jobs.addAll(batches.documents(account));
        jobs.sort(Comparator.comparing(Job::requestedAt).reversed().thenComparing(Job::id));
        for(var project:spaces) projects.require(project,account);
        for(var project:syncSpaces) projects.require(project,account);
        if(!account.equals(Accounts.current(request))) throw new ResponseStatusException(UNAUTHORIZED);
        return jobs;
    }
}
