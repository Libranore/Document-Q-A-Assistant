package local.workspace.delivery;

import java.time.*;
import java.util.*;
import local.workspace.ModelPolicy;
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
    private final ProjectOverview overview;
    private final String policyRevision;
    final boolean configured;

    BriefJobs(DeliveryDatabase data,BriefMapper events,ProjectOverview overview,ModelPolicy policy,
              @Value("${manual.model.grants:}") String grants,@Value("${brief.namesrv:}") String namesrv) {
        this.data=data;
        this.events=events;
        this.overview=overview;
        this.configured=!namesrv.isBlank();
        this.policyRevision=ModelPolicy.digest(List.of("brief-1",BriefRunner.PROMPT,"outbound-1",grants,policy.url,
            policy.model,policy.output,policy.timeout).toString());
    }

    record Scope(Window window,String factsRevision,String accessRevision) {
        boolean matches(Facts facts) {
            return facts.factsRevision().equals(factsRevision) && facts.accessRevision().equals(accessRevision);
        }
    }
    sealed interface Snapshot permits Status, BillingNotice {}
    record BillingNotice(boolean previousBillingUncertain) implements Snapshot {}
    record Status(String jobId,Window window,String factsRevision,String accessRevision,String state,
                  String result,Instant analyzedAt,boolean billingUncertain,boolean previousBillingUncertain)
        implements Snapshot {}
    private static final Set<String> REPLACE=Set.of("failed","stale","cancelled","uncertain","dead");
    private static String id() {return UUID.randomUUID().toString();}

    Status refresh(String account,Scope scope) {
        if(scope.window==null) throw new ResponseStatusException(BAD_REQUEST);
        return data.tx.execute(tx->{
            String period=scope.window.name();
            data.db.update("insert into brief_target(account,period) values(?,?) on conflict do nothing",account,period);
            record Target(long generation,String jobId) {}
            var target=data.db.queryForObject("""
                select generation,job_id from brief_target where account=? and period=? for update
                """,(r,i)->new Target(r.getLong(1),r.getString(2)),account,period);
            var facts=overview.personalFacts(account,scope.window);
            if(!scope.matches(facts)) throw new ResponseStatusException(CONFLICT);
            if(target.jobId!=null) {
                var existing=status(account,target.jobId,facts);
                if(!REPLACE.contains(existing.state)) return existing;
            }
            String job=id();
            long now=System.currentTimeMillis();
            data.db.update("""
                insert into brief_job(job_id,account,period,generation,facts_revision,access_revision,
                    policy_revision,state,requested_at,expires_at)
                values(?,?,?,?,?,?,?,'pending',?,?)
                """,job,account,period,target.generation+1,scope.factsRevision,scope.accessRevision,
                    policyRevision,now,now+Duration.ofHours(24).toMillis());
            events.enqueue(id(),job,now);
            if(data.db.update("""
                update brief_target set generation=generation+1,job_id=? where account=? and period=?
                """,job,account,period)!=1) throw new ResponseStatusException(CONFLICT);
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
        var facts=overview.personalFacts(claim.account(),claim.window());
        var status=status(claim.account(),claim.id(),facts);
        if(!status.state.equals("running")) return null;
        return Boolean.TRUE.equals(data.db.queryForObject("""
            select exists(select 1 from brief_job where job_id=? and execution_id=? and lease_until>?)
            """,Boolean.class,claim.id(),claim.execution(),System.currentTimeMillis()))?facts:null;
    }

    boolean publish(BriefRunner.Claim claim,String state,String text,long retryAt) {
        return Boolean.TRUE.equals(data.tx.execute(tx->{
            data.db.queryForObject("""
                select generation from brief_target where account=? and period=? for update
                """,Long.class,claim.account(),claim.window().name());
            boolean valid=current(claim)!=null;
            boolean success=valid && state.equals("complete");
            // A stale execution cannot publish content. Losing its external response still leaves a charge at risk.
            String recorded=valid || state.equals("uncertain") ? state : "stale";
            long now=System.currentTimeMillis();
            int changed=data.db.update("""
                update brief_job set state=?,result_text=?,analyzed_at=?,retry_at=?,lease_until=0,execution_id=null
                where job_id=? and execution_id=? and state in ('claimed','running') and lease_until>? and not cancelled
                """,recorded,success?text:null,success?now:null,retryAt,claim.id(),claim.execution(),now);
            return valid && changed==1;
        }));
    }

    Status cancel(String account,String job) {
        return data.tx.execute(tx->{
            int changed=data.db.update("""
                update brief_job set cancelled=true,
                    state=case when state='running' then 'uncertain' else 'cancelled' end,
                    execution_id=case when state='running' then execution_id else null end,lease_until=0
                where account=? and job_id=? and state in ('pending','ready','claimed','running','waiting')
                """,account,job);
            var status=get(account,job);
            if(changed==0 && !"cancelled".equals(status.state)) throw new ResponseStatusException(CONFLICT);
            return status;
        });
    }

    Optional<Snapshot> latest(String account,Window window) {
        // A read must never create a target or enqueue a replacement for a cancelled call.
        return data.db.queryForList("""
            select job_id from brief_target where account=? and period=? and job_id is not null
            """,String.class,account,window.name()).stream().findFirst()
            .map(job->status(account,job,overview.personalFacts(account,window)))
            .filter(job->job.window==window)
            .flatMap(job->{
                if(!"stale".equals(job.state)) return Optional.of(job);
                // Obsolete work cannot supply identifiers, revisions or text. Its charge may still be unresolved.
                if(job.billingUncertain || job.previousBillingUncertain) return Optional.of(new BillingNotice(true));
                return Optional.empty();
            });
    }

    Status get(String account,String job) {
        var period=data.db.queryForList("select period from brief_job where account=? and job_id=?",
            String.class,account,job).stream().findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
        return status(account,job,overview.personalFacts(account,Window.valueOf(period)));
    }

    private Status status(String account,String job,Facts known) {
        var row=data.db.query("""
            select j.*,o.attempts send_attempts,t.job_id current_job,t.generation target_generation,
              exists(select 1 from brief_job older where older.account=j.account and older.period=j.period
                  and older.generation<j.generation and older.state in ('running','uncertain')) previous_uncertain
            from brief_job j join brief_outbox o on o.job_id=j.job_id
            join brief_target t on t.account=j.account and t.period=j.period
            where j.job_id=? and j.account=?
            """,(r,i)->{
                Window window=Window.valueOf(r.getString("period"));
                var scope=new Scope(window,r.getString("facts_revision"),r.getString("access_revision"));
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
                return new Status(job,window,scope.factsRevision,scope.accessRevision,state,
                    success?r.getString("result_text"):null,success?Instant.ofEpochMilli(r.getLong("analyzed_at")):null,
                    "uncertain".equals(r.getString("state")) ||
                        ("stale".equals(state) && "running".equals(r.getString("state"))),
                    r.getBoolean("previous_uncertain"));
            },job,account);
        return row.stream().findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
    }
}
