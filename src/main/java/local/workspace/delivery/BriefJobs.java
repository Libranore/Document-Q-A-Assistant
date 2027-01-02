package local.workspace.delivery;

import java.time.*;
import java.util.*;
import java.util.concurrent.ThreadLocalRandom;
import org.springframework.scheduling.annotation.Scheduled;
import local.workspace.ModelPolicy;
import local.workspace.ModelTrace;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;
import local.workspace.delivery.ProjectOverview.*;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class BriefJobs {
    private final DeliveryDatabase data;
    private final BriefMapper events;
    private final BriefCache cache;
    private final long checkMs;
    private final ProjectOverview overview;
    private final String policyRevision;
    private final ModelTrace traces;
    final boolean configured;

    BriefJobs(DeliveryDatabase data,BriefMapper events,ProjectOverview overview,ModelPolicy policy,ModelTrace traces,
              BriefCache cache,@Value("${brief.check-ms:300000}") long checkMs,
              @Value("${manual.model.grants:}") String grants,@Value("${brief.namesrv:}") String namesrv) {
        this.data=data;
        this.cache=cache;
        this.checkMs=Math.max(3000,checkMs);
        this.events=events;
        this.overview=overview;
        this.traces=traces;
        this.configured=!namesrv.isBlank();
        this.policyRevision=ModelPolicy.digest(List.of("brief-2",BriefRunner.PROMPT,BriefRunner.PROJECT,
            BriefRunner.CHANGES,"outbound-1",grants,policy.url,
            policy.model,policy.output,policy.timeout).toString());
    }

    enum Topic { summary, changes }
    record Scope(Window window,String factsRevision,String accessRevision,String project,boolean visible,Topic topic) {
        Scope { if(topic==null) topic=Topic.summary; }
        String space() {return project==null?"personal":project;}
        boolean matches(Facts facts) {
            return facts.factsRevision().equals(factsRevision) && facts.accessRevision().equals(accessRevision);
        }
    }
    sealed interface Snapshot permits Status, BillingNotice {}
    record BillingNotice(boolean previousBillingUncertain) implements Snapshot {}
    record Status(String jobId,long generation,String project,Topic topic,Window window,String factsRevision,String accessRevision,String state,
                  String result,Instant analyzedAt,boolean billingUncertain,boolean previousBillingUncertain) implements Snapshot {
        boolean canRetry() {return !billingUncertain && !previousBillingUncertain && Set.of("failed","cancelled").contains(state);}
    }
    private static final Set<String> REPLACE=Set.of("failed","stale","cancelled","uncertain","dead");
    private static String id() {return UUID.randomUUID().toString();}

    Status refresh(String account,Scope scope) {
        if(scope.window==null || "personal".equals(scope.project) || scope.space().length()>36 || scope.visible && scope.topic!=Topic.summary) throw new ResponseStatusException(BAD_REQUEST);
        return request(account,scope,null);
    }

    @Scheduled(fixedDelay=500)
    void refreshDue() {
        long now=System.currentTimeMillis();
        record Due(String job,String account,Scope scope) {}
        var due=data.db.query("""
            select job_id,account,period,space_id from brief_target where watch_until>? and check_after<=?
            order by check_after limit 8
            """,(r,i)->new Due(r.getString(1),r.getString(2),
                new Scope(Window.valueOf(r.getString(3)),null,null,project(r.getString(4)),false,Topic.summary)),now,now);
        for(var item:due) {
            try { request(item.account,item.scope,item.job); }
            catch(ResponseStatusException revoked) {
                // A new membership requires a new visible request.
                data.db.update("update brief_target set watch_until=0 where job_id=?",item.job);
            }
        }
    }

    private Status request(String account,Scope scope,String scheduledJob) {
        return data.tx.execute(tx->{
            String period=scope.window.name();
            data.db.update("insert into brief_target(account,period,space_id,topic) values(?,?,?,?) on conflict do nothing",
                account,period,scope.space(),scope.topic.name());
            record Target(long generation,String jobId,long due) {}
            var target=data.db.queryForObject("""
                select generation,job_id,check_after from brief_target where account=? and period=? and space_id=? and topic=? for update
                """,(r,i)->new Target(r.getLong(1),r.getString(2),r.getLong(3)),account,period,scope.space(),scope.topic.name());
            long now=System.currentTimeMillis();
            boolean scheduled=scheduledJob!=null;
            if(scheduled && (!scheduledJob.equals(target.jobId) || target.due>now)) return null;
            var facts=overview.facts(account,scope.window,scope.project);
            if(!scheduled && !scope.matches(facts)) throw new ResponseStatusException(CONFLICT);
            if(scope.visible || scheduled) {
                long midnight=LocalDate.now(ZoneId.of("Asia/Shanghai")).plusDays(1)
                    .atStartOfDay(ZoneId.of("Asia/Shanghai")).toInstant().toEpochMilli();
                data.db.update("""
                    update brief_target set watch_until=?,check_after=? where account=? and period=? and space_id=? and topic=?
                    """,midnight,now+checkMs,account,period,scope.space(),scope.topic.name());
            }
            if(target.jobId!=null) {
                var existing=status(account,target.jobId,facts);
                if(!scheduled && "complete".equals(existing.state)) {
                    // A refresh that returned a finished result is a reuse, not another job attempt.
                    var reuse=traces.begin("brief",id(),existing.jobId).owner(account);
                    reuse.stage("brief-cache-hit");
                    reuse.finish("complete",false,List.of());
                }
                // Neither a timer nor a page reopen can authorize another potentially billable call.
                if((scheduled || scope.visible) && (existing.billingUncertain || existing.previousBillingUncertain)) {
                    if(!scheduled && existing.state.equals("stale")) throw new ResponseStatusException(CONFLICT);
                    return existing;
                }
                if(!REPLACE.contains(existing.state) || ((scheduled || scope.visible) && !existing.state.equals("stale")))
                    return existing;
            }
            String job=id();
            data.db.update("""
                insert into brief_job(job_id,account,period,generation,facts_revision,access_revision,
                    policy_revision,state,requested_at,expires_at,space_id,topic)
                values(?,?,?,?,?,?,?,'pending',?,?,?,?)
                """,job,account,period,target.generation+1,facts.factsRevision(),facts.accessRevision(),
                    policyRevision,now,now+Duration.ofHours(24).toMillis()-ThreadLocalRandom.current().nextLong(600000),scope.space(),scope.topic.name());
            events.enqueue(id(),job,now);
            if(target.jobId!=null) cache.replaced(target.jobId);
            if(data.db.update("""
                update brief_target set generation=generation+1,job_id=? where account=? and period=? and space_id=? and topic=?
                """,job,account,period,scope.space(),scope.topic.name())!=1) throw new ResponseStatusException(CONFLICT);
            return status(account,job,facts);
        });
    }

    void renew(BriefRunner.Claim claim) {
        var facts=current(claim);
        if(facts==null) return;
        long now=System.currentTimeMillis();
        data.db.update("""
            update brief_job set lease_until=? where job_id=? and execution_id=?
            and state in ('claimed','running') and not cancelled and lease_until>? and expires_at>?
            and facts_revision=? and access_revision=? and policy_revision=?
            and exists (select 1 from brief_target t where t.job_id=brief_job.job_id and t.generation=brief_job.generation)
            """,now+60000,claim.id(),claim.execution(),now,now,facts.factsRevision(),facts.accessRevision(),policyRevision);
    }

    boolean startCall(BriefRunner.Claim claim) {
        long now=System.currentTimeMillis();
        return data.db.update("""
            update brief_job set state='running' where job_id=? and execution_id=? and state='claimed'
            and lease_until>? and expires_at>? and not cancelled
            and exists (select 1 from brief_target t where t.job_id=brief_job.job_id and t.generation=brief_job.generation)
            """,claim.id(),claim.execution(),now,now)==1;
    }

    Facts current(BriefRunner.Claim claim) {
        Facts facts;
        try { facts=overview.facts(claim.account(),claim.window(),project(claim.space())); }
        catch(ResponseStatusException revoked) { return null; }
        var status=status(claim.account(),claim.id(),facts);
        if(!status.state.equals("running")) return null;
        return Boolean.TRUE.equals(data.db.queryForObject("""
            select exists(select 1 from brief_job where job_id=? and execution_id=? and lease_until>?)
            """,Boolean.class,claim.id(),claim.execution(),System.currentTimeMillis()))?facts:null;
    }

    boolean publish(BriefRunner.Claim claim,String state,String text,long retryAt) {
        return Boolean.TRUE.equals(data.tx.execute(tx->{
            data.db.queryForObject("""
                select generation from brief_target where account=? and period=? and space_id=? and topic=? for update
                """,Long.class,claim.account(),claim.window().name(),claim.space(),claim.topic().name());
            boolean valid=current(claim)!=null;
            boolean success=valid && state.equals("complete");
            // Publication needs current facts. A lost outbound response still matters after replacement.
            String recorded=valid || state.equals("uncertain") ? state : "stale";
            long now=System.currentTimeMillis();
            int changed=data.db.update("""
                update brief_job set state=?,result_text=?,analyzed_at=?,retry_at=?,lease_until=0,execution_id=null
                where job_id=? and execution_id=? and state in ('claimed','running') and lease_until>? and not cancelled
                """,recorded,success?text:null,success?now:null,retryAt,claim.id(),claim.execution(),now);
            return valid && changed==1;
        }));
    }

    // Serialize a center command with business-page refreshes of the same target.
    Status command(String account,String job,boolean retry) {
        return data.tx.execute(tx->{
            var target=data.db.queryForList("select job_id from brief_target where account=? and job_id=? for update",
                String.class,account,job);
            if(target.isEmpty()) throw new ResponseStatusException(NOT_FOUND);
            var current=get(account,job);
            if("stale".equals(current.state)) throw new ResponseStatusException(NOT_FOUND);
            if(!retry) return cancel(account,job);
            if(!current.canRetry()) throw new ResponseStatusException(CONFLICT);
            return refresh(account,new Scope(current.window,current.factsRevision,current.accessRevision,current.project,false,current.topic));
        });
    }

    Status cancel(String account,String job) {
        return data.tx.execute(tx->{
            int changed=data.db.update("""
                update brief_job set cancelled=true,execution_id=null,lease_until=0,
                    state=case when state='running' then 'uncertain' else 'cancelled' end
                where account=? and job_id=? and state in ('pending','ready','claimed','running','waiting')
                """,account,job);
            var status=get(account,job);
            if(changed==0 && !"cancelled".equals(status.state)) throw new ResponseStatusException(CONFLICT);
            return status;
        });
    }

    private static String project(String space) {return "personal".equals(space)?null:space;}

    Optional<Snapshot> latest(String account,String project,Window window,Topic topic) {
        if("personal".equals(project)) throw new ResponseStatusException(BAD_REQUEST);
        var job=data.db.queryForList("""
            select job_id from brief_target where account=? and space_id=? and period=? and topic=? and job_id is not null
            """,String.class,account,project==null?"personal":project,window.name(),topic.name()).stream().findFirst();
        if(job.isEmpty()) {
            if(project!=null) overview.facts(account,window,project);
            return Optional.empty();
        }
        var status=get(account,job.get());
        if(status.window!=window || status.topic!=topic || !Objects.equals(project,status.project))
            throw new ResponseStatusException(NOT_FOUND);
        if(!status.state.equals("stale")) return Optional.of(status);
        // No obsolete job identifiers, access revisions or analysis may survive a scope change.
        if(status.billingUncertain || status.previousBillingUncertain) return Optional.of(new BillingNotice(true));
        return Optional.empty();
    }

    Status get(String account,String job) {
        var key=data.db.query("select period,space_id from brief_job where account=? and job_id=?",
            (r,i)->new Scope(Window.valueOf(r.getString(1)),null,null,project(r.getString(2)),false,Topic.summary),account,job).stream().findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
        return status(account,job,overview.facts(account,key.window,key.project));
    }

    private Status status(String account,String job,Facts known) {
        var row=data.db.query("""
            select j.period,j.topic,j.generation,j.facts_revision,j.access_revision,j.space_id,j.state,j.policy_revision,
                j.expires_at,j.cancelled,j.requested_at,j.analyzed_at,o.attempts send_attempts,
                t.job_id current_job,t.generation target_generation,
                exists(select 1 from brief_job older where older.account=j.account and older.period=j.period
                    and older.space_id=j.space_id and older.topic=j.topic and older.generation<j.generation
                    and older.state in ('running','uncertain')) previous_uncertain
            from brief_job j join brief_outbox o on o.job_id=j.job_id
            join brief_target t on t.account=j.account and t.period=j.period and t.space_id=j.space_id and t.topic=j.topic
            where j.job_id=? and j.account=?
            """,(r,i)->{
                Window window=Window.valueOf(r.getString("period"));
                var scope=new Scope(window,r.getString("facts_revision"),r.getString("access_revision"),project(r.getString("space_id")),false,
                    Topic.valueOf(r.getString("topic")));
                String state=r.getString("state");
                if(!job.equals(r.getString("current_job")) || r.getLong("generation")!=r.getLong("target_generation")
                    || !policyRevision.equals(r.getString("policy_revision"))
                    || r.getLong("expires_at")<=System.currentTimeMillis()
                    || !scope.matches(known)) state="stale";
                else if(r.getBoolean("cancelled")) state="cancelled";
                else if(state.equals("pending") && (!configured || r.getInt("send_attempts")>0
                    || System.currentTimeMillis()-r.getLong("requested_at")>5000)) state="delayed";
                if(state.equals("claimed")) state="running";
                boolean success=state.equals("complete");
                return new Status(job,r.getLong("generation"),scope.project,scope.topic,window,scope.factsRevision,scope.accessRevision,
                    state,null,success?Instant.ofEpochMilli(r.getLong("analyzed_at")):null,
                    "uncertain".equals(r.getString("state")) || ("stale".equals(state) && "running".equals(r.getString("state"))),
                    r.getBoolean("previous_uncertain"));
            },job,account);
        var status=row.stream().findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
        if(!"complete".equals(status.state)) return status;
        return new Status(job,status.generation,status.project,status.topic,status.window,status.factsRevision,status.accessRevision,
            status.state,cache.read(account,status,policyRevision),status.analyzedAt,status.billingUncertain,status.previousBillingUncertain);
    }
}
