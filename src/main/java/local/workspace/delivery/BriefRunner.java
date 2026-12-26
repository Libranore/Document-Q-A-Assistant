package local.workspace.delivery;

import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import java.io.IOException;
import java.net.URI;
import java.net.http.*;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.*;
import local.workspace.ModelPolicy;
import local.workspace.ModelTrace;
import org.slf4j.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import local.workspace.delivery.ProjectOverview.*;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class BriefRunner {
    static final String PROMPT="""
        你是个人简报助手。只根据当前本人本地职责的统计数字，给出两句简短中文解读与建议。
        open 是当前未结职责数，changes 是窗口内变化总数，window 为 today（今天）或 week（近七天）。
        不推测项目、原因、审批、测试、生产或交付结论，不提供链接，不替用户做决定。
        """;
    private final Logger log=LoggerFactory.getLogger(BriefRunner.class);
    private final DeliveryDatabase data;
    private final BriefJobs jobs;
    private final ModelPolicy policy;
    private final ModelTrace traces;
    private final ObjectMapper json;
    private final String key;
    private final ScheduledExecutorService worker=Executors.newSingleThreadScheduledExecutor();
    private final ScheduledExecutorService renewals=Executors.newSingleThreadScheduledExecutor();
    private final ScheduledExecutorService timer=Executors.newSingleThreadScheduledExecutor();
    private final HttpClient client=HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(4))
        .followRedirects(HttpClient.Redirect.NEVER).build();

    BriefRunner(DeliveryDatabase data,BriefJobs jobs,ModelPolicy policy,ModelTrace traces,ObjectMapper json,
                @Value("${manual.model.key:}") String key) {
        this.data=data;
        this.jobs=jobs;
        this.policy=policy;
        this.traces=traces;
        this.json=json;
        this.key=key;
    }

    @PostConstruct void start() {
        if(jobs.configured) worker.scheduleWithFixedDelay(this::step,0,500,TimeUnit.MILLISECONDS);
    }
    @PreDestroy void stop() {
        worker.shutdownNow();
        renewals.shutdownNow();
        timer.shutdownNow();
    }

    record Claim(String id,String account,Window window,String execution,int attempt) {}
    private void step() {
        try {
            long now=System.currentTimeMillis();
            // A timed-out external call could have been billed. Never silently submit it again.
            data.db.update("""
                update brief_job set state=case when state='running' then 'uncertain'
                    when attempts>=5 then 'failed' else 'ready' end, execution_id=null,lease_until=0
                where state in ('claimed','running') and lease_until<=? and not cancelled
                """,now);
            var claims=data.db.query("""
                select job_id,account,period,attempts from brief_job
                where state in ('ready','waiting') and retry_at<=? and not cancelled order by requested_at limit 1
                """,(r,i)->new Claim(r.getString(1),r.getString(2),Window.valueOf(r.getString(3)),
                    UUID.randomUUID().toString(),r.getInt(4)+1),now);
            if(claims.isEmpty()) return;
            var claim=claims.get(0);
            if(data.db.update("""
                update brief_job set state='claimed',execution_id=?,lease_until=?,attempts=attempts+1
                where job_id=? and state in ('ready','waiting') and retry_at<=? and not cancelled
                """,claim.execution,now+60000,claim.id,now)==1) analyze(claim);
        } catch(Exception failure) {
            log.warn("Brief runner unavailable ({})",failure.getClass().getSimpleName());
        }
    }

    private void analyze(Claim claim) {
        var trace=traces.begin("brief",claim.id,claim.id);
        String state="failed",outcome="failed",text=null;
        long retryAt=0;
        boolean sent=false;
        var renewal=renewals.scheduleWithFixedDelay(()->{
            try { jobs.renew(claim); }
            catch(RuntimeException e) { log.warn("Brief renewal failed job={}",claim.id()); }
        },15,15,TimeUnit.SECONDS);
        try {
            var facts=jobs.current(claim);
            if(facts==null) {
                outcome=state="stale";
            } else {
                trace.stage("scope");
                var input=json.valueToTree(Map.of("open",facts.open(),"changes",facts.changes(),"window",claim.window));
                try(var lease=policy.authorize("personal","brief",PROMPT,input,claim.account(),facts.projects())) {
                    if(jobs.current(claim)==null || !jobs.startCall(claim)) outcome=state="stale";
                    else {
                        sent=true;
                        text=invoke(lease,trace);
                        outcome=state="complete";
                    }
                }
            }
        } catch(ModelPolicy.Denied denied) {
            outcome=denied.getMessage();
            if(claim.attempt<5 && Set.of("busy","quota-wait","quota-unavailable").contains(outcome)) {
                state="waiting";
                retryAt=System.currentTimeMillis()+Math.max(denied.delay,1000L<<claim.attempt);
            }
        } catch(InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            outcome="interrupted";
        } catch(Exception failure) {
            outcome=failure instanceof HttpTimeoutException?"timeout":"unavailable";
        } finally {
            renewal.cancel(false);
        }
        if(sent && !"complete".equals(state)) state="uncertain";
        try {
            if(!jobs.publish(claim,state,text,retryAt)) outcome="stale";
        } finally {
            trace.finish(outcome,!outcome.equals("complete"),List.of(claim.id));
        }
    }

    private String invoke(ModelPolicy.Lease lease,ModelTrace.Run trace) throws IOException,InterruptedException {
        var messages=List.of(Map.of("role","system","content",PROMPT),Map.of("role","user","content",lease.content));
        byte[] body=json.writeValueAsBytes(Map.of("model",policy.model,"messages",messages,
            "stream",false,"max_tokens",Math.min(512,policy.output)));
        var request=HttpRequest.newBuilder(URI.create(policy.url)).timeout(Duration.ofMillis(policy.timeout))
            .header("Authorization","Bearer "+key).header("Content-Type","application/json")
            .POST(HttpRequest.BodyPublishers.ofByteArray(body)).build();
        long deadline=System.nanoTime()+TimeUnit.MILLISECONDS.toNanos(policy.timeout);
        trace.call(lease,PROMPT);
        var response=client.send(request,HttpResponse.BodyHandlers.ofInputStream());
        try(var input=response.body()) {
            if(response.statusCode()!=200) throw new IOException();
            var timeout=timer.schedule(()->{try {input.close();} catch(IOException ignored) {}},
                deadline-System.nanoTime(),TimeUnit.NANOSECONDS);
            try {
                byte[] reply=input.readNBytes(65537);
                if(System.nanoTime()>=deadline) throw new HttpTimeoutException("brief");
                if(reply.length>65536) throw new IOException();
                var payload=json.readTree(reply);
                trace.usage(payload.at("/usage/total_tokens").asLong(-1));
                var content=payload.at("/choices/0/message/content");
                if(!content.isTextual() || content.asText().isBlank() || content.asText().length()>2048
                    || !"stop".equals(payload.at("/choices/0/finish_reason").asText("stop"))) throw new IOException();
                return content.asText().strip();
            } finally {timeout.cancel(false);}
        }
    }
}
