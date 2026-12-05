package local.workspace.delivery;

import com.fasterxml.jackson.core.type.TypeReference;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.*;
import jakarta.annotation.PreDestroy;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;
import static local.workspace.delivery.ApprovalHistory.*;
import static local.workspace.delivery.DecisionInquiry.*;
import static org.springframework.http.HttpStatus.*;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class InquiryRuns {
    record Progress(String status,String reason,String pending,int calls,long waitMs,List<String> completed) {}
    record Entry(String id,String question) {}
    private record Checkpoint(String question,Instant at,String phase,String timeScope,int retries,Investigation result) {}
    private final long leaseMs;
    private final ScheduledExecutorService heartbeats=Executors.newSingleThreadScheduledExecutor();
    @PreDestroy void stopHeartbeats() {heartbeats.shutdownNow();}
    private final DeliveryDatabase data;
    private final PrivateProjects projects;
    private final RepositorySync sync;
    private final ProjectEvidence evidence;
    private final CandidateSearch search;
    private final ApprovalHistory history;
    private final DecisionInquiry worker;
    private final int budget;
    InquiryRuns(DeliveryDatabase data,PrivateProjects projects,RepositorySync sync,ProjectEvidence evidence,
                CandidateSearch search,ApprovalHistory history,DecisionInquiry worker,
                @Value("${delivery.inquiry-step-budget:3}") int budget,
                @Value("${delivery.inquiry-lease-ms:90000}") long leaseMs) {
        if(leaseMs<1000) throw new IllegalArgumentException("delivery.inquiry-lease-ms must be at least 1000");
        this.leaseMs=leaseMs;
        if(budget<1) throw new IllegalArgumentException("delivery.inquiry-step-budget must be positive");
        this.data=data;this.projects=projects;this.sync=sync;this.evidence=evidence;
        this.search=search;this.history=history;this.worker=worker;this.budget=budget;
    }
    String create(String project,String account,String question,Instant at,ProjectEvidence.Scope scope,boolean current) {
        String key=UUID.randomUUID().toString();
        var plan=new Plan("",EvidenceSearch.environment(question),"decision");
        var initial=new Investigation(plan,new Answer("",List.of()),scope);
        data.tx.executeWithoutResult(tx->{
            data.db.update("insert into delivery_chat values(?,?,?,?,?,?)",key,project,account,question,at.toString(),sync.encode(initial));
            data.db.update("insert into delivery_inquiry(chat,time_scope,phase,status,reason) values(?,?,'sources','paused','等待查证')",key,current?"current":at.toString());
        });
        return key;
    }
    List<Entry> unfinished(String project,String account) {
        return data.db.query("""
            select c.id,c.question from delivery_chat c join delivery_inquiry r on r.chat=c.id
            where c.project=? and c.account=? and r.status<>'complete' order by c.id
            """,(r,i)->new Entry(r.getString(1),r.getString(2)),project,account);
    }
    private long now() {
        return data.db.queryForObject("select current_timestamp",java.sql.Timestamp.class).getTime();
    }
    Progress progress(String key) {
        long time=now();
        var completed=data.db.queryForList("select description from delivery_inquiry_event where chat=? and description<>'' order by event_id",String.class,key);
        return data.db.query("""
            select status,reason,phase,due,(select count(*) from delivery_inquiry_event where chat=r.chat and description=''),
                   wait_ms,waiting_since from delivery_inquiry r where chat=?
            """,(r,i)->{
            boolean expired=r.getString(1).equals("running") && r.getLong(4)<=time;
            String pending=switch(r.getString(3)) {
                case "sources" -> "检索可读原文";
                case "plan" -> "核对问题范围并生成回答";
                case "verify" -> "核验回答及引用";
                default -> "";
            };
            return new Progress(expired?"paused":r.getString(1),expired?"工作进程中断，租约已过期":r.getString(2),pending,r.getInt(5),r.getLong(6)+(r.getLong(7)==0?0:Math.max(0,time-r.getLong(7))),completed);
        },key).stream().findFirst().orElse(new Progress("complete","","",0,0,List.of()));
    }
    void advance(String project,String key,String account) {
        projects.require(project,account);
        String token=UUID.randomUUID().toString();
        long time=now();
        if(data.db.update("""
            update delivery_inquiry set lease=?,due=?,retry_count=case when status='waiting' then retry_count else 0 end,status='running',reason='',
                wait_ms=wait_ms+case when waiting_since>0 then ?-waiting_since else 0 end,waiting_since=0
            where chat=? and (status='paused' or (status in ('running','waiting') and due<=?))
            """,token,time+leaseMs,time,key,time)==0) return;
        var renewal=heartbeats.scheduleWithFixedDelay(()->{
            long now=now();
            if(now-time<120_000) data.db.update("update delivery_inquiry set due=? where chat=? and lease=? and due>?",
                now+leaseMs,key,token,now);
        },leaseMs/3,leaseMs/3,TimeUnit.MILLISECONDS);
        try {
            var checkpoint=data.db.queryForObject("""
                select question,cutoff,phase,time_scope,retry_count,payload from delivery_chat join delivery_inquiry on chat=id
                where id=? and project=? and account=?
                """,(r,i)->new Checkpoint(r.getString(1),Instant.parse(r.getString(2)),r.getString(3),r.getString(4),r.getInt(5),
                    sync.decode(r.getString(6),new TypeReference<Investigation>(){})),key,project,account);
            var sources=evidence.sources(project,account,checkpoint.at,null);
            var scope=checkpoint.result.scope();
            var docs=evidence.scoped(project,sources,scope);
            java.util.function.Function<Plan,Investigation> verify=plan->new Investigation(plan,
                history.answer(checkpoint.question,plan,search.rank(checkpoint.question,plan,docs,
                    new CandidateSearch.Scope(project,account,checkpoint.timeScope,sources.online(),scope),true).hits(),checkpoint.at),scope);
            String phase=checkpoint.phase;
            var result=checkpoint.result;
            int steps=0;
            if(phase.equals("sources")) {
                result=verify.apply(result.plan());
                phase=sources.online()?"plan":"done";
                save(project,account,key,token,phase,result);
                steps++;
            }
            if(phase.equals("plan") && steps<budget) {
                if(sources.online()) {
                    worker.investigate(checkpoint.question,checkpoint.retries,attempt->charge(key,token,attempt),plan->{
                        var checked=verify.apply(plan);
                        save(project,account,key,token,"verify",checked);
                        return checked.answer();
                    });
                } else save(project,account,key,token,"verify",verify.apply(result.plan()));
                phase="verify";
                steps++;
            }
            if(phase.equals("verify") && steps<budget) {
                // A resumed verification reopens the member's current sources.
                var checked=checkpoint.phase.equals("verify")?verify.apply(result.plan()):null;
                save(project,account,key,token,"done",checked);
                phase="done";
            }
            if(!phase.equals("done")) pause(key,token,"本轮查证预算已用完");
        } catch(WorkerStop stop) {
            if(stop.delay==0) pause(key,token,stop.getMessage());
            else {
                long since=now();
                data.db.update("""
                    update delivery_inquiry set status='waiting',reason=?,lease=null,due=?,waiting_since=?,retry_count=?
                    where chat=? and lease=? and due>?
                    """,stop.getMessage(),since+stop.delay,since,stop.retries,key,token,since);
            }
        } catch(ResponseStatusException e) {
            pause(key,token,e.getStatusCode()==SERVICE_UNAVAILABLE?"模型暂时不可用":"取材中断");
            if(e.getStatusCode()!=SERVICE_UNAVAILABLE) throw e;
        } catch(RuntimeException e) {
            pause(key,token,"工作进程中断");
            throw e;
        } finally {renewal.cancel(false);}
    }
    private void charge(String key,String token,int attempt) {
        data.tx.executeWithoutResult(tx->{
            long time=now();
            if(data.db.update("update delivery_inquiry set due=? where chat=? and lease=? and due>?",
                time+leaseMs,key,token,time)!=1) throw new ResponseStatusException(CONFLICT);
            data.db.update("insert into delivery_inquiry_event values(?,?,'') on conflict do nothing",key,token+"-"+attempt);
        });
    }
    private record Waiting(String project,String chat,String account) {}
    @org.springframework.scheduling.annotation.Scheduled(fixedDelay=500)
    void continueWaiting() {
        var ready=data.db.query("""
            select project,chat,account from delivery_inquiry join delivery_chat on chat=id
            where status='waiting' and due<=? order by due limit 8
            """,(r,i)->new Waiting(r.getString(1),r.getString(2),r.getString(3)),now());
        for(var entry:ready) {
            try {advance(entry.project,entry.chat,entry.account);}
            catch(ResponseStatusException ex) {
                if(ex.getStatusCode()==NOT_FOUND)
                    data.db.update("update delivery_inquiry set status='paused',reason='项目权限已变更' where chat=? and status='waiting'",entry.chat);
            }
        }
    }
    private void pause(String key,String token,String reason) {
        data.db.update("update delivery_inquiry set status='paused',reason=?,lease=null where chat=? and lease=? and due>?",reason,key,token,now());
    }
    private void save(String project,String account,String key,String token,String phase,Investigation result) {
        data.tx.executeWithoutResult(tx->{
            projects.require(project,account);
            boolean done=phase.equals("done");
            long time=now();
            if(data.db.update("""
                update delivery_inquiry set phase=?,status=?,lease=?,due=? where chat=? and lease=? and due>?
                """,phase,done?"complete":"running",done?null:token,time+leaseMs,key,token,time)!=1)
                throw new ResponseStatusException(CONFLICT,"查证租约已过期");
            String event=switch(phase) {
                case "plan" -> "1-已检索可读原文";
                case "verify" -> "2-已核对问题范围";
                case "done" -> "3-已核验回答及引用";
                default -> throw new IllegalArgumentException(phase);
            };
            data.db.update("insert into delivery_inquiry_event values(?,?,?) on conflict do nothing",key,event.substring(0,1),event.substring(2));
            if(result==null) return;
            data.db.update("update delivery_chat set payload=? where id=?",sync.encode(result),key);
            for(var ref:result.answer().citations().stream().filter(r->r.kind()==SourceKind.PERSONAL).distinct()
                    .sorted(Comparator.comparing(Reference::blob)).toList()) {
                UUID manual=UUID.fromString(ref.blob());
                data.db.queryForObject("select id from project_manual where id=? and owner=? for update",UUID.class,manual,account);
                var versions=data.db.queryForList("select id from manual_version where project_id=? and version_number=?",UUID.class,manual,ref.sourceNumber());
                if(versions.isEmpty()) throw new ResponseStatusException(CONFLICT);
                data.db.update("insert into delivery_personal_citation values(?,?) on conflict do nothing",key,versions.get(0));
            }
        });
    }
}
