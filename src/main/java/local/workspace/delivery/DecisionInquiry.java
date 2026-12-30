package local.workspace.delivery;

import com.fasterxml.jackson.databind.JsonNode;
import local.workspace.ModelPolicy;
import local.workspace.ModelTrace;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import static local.workspace.delivery.ReplayStore.*;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class DecisionInquiry {
    private static final int TOOL_BUDGET = 6;
    private static final Set<String> KINDS = Set.of("spec","rule","approval","adoption","discussion");
    private final ReplayStore store;
    private final ObjectMapper json;
    private final String python;
    private final String script;
    private final ModelPolicy policy;

    DecisionInquiry(ReplayStore store, ObjectMapper json, @Value("${delivery.python:python}") String python,
                    @Value("${delivery.agent:agent/decision.py}") String script,
                    ModelPolicy policy) {
        this.policy=policy;
        this.store = store;
        this.json = json;
        this.python = python;
        this.script = script;
    }

    private static class Trace {
        final String id = UUID.randomUUID().toString();
        final List<Step> steps = new ArrayList<>();
        final Map<String, Source> observed = new HashMap<>();

        void record(String kind, List<Source> records, long start) {
            records.forEach(s -> observed.put(s.id(), s));
            steps.add(new Step(kind, records.stream().map(Source::id).toList(),
                TimeUnit.NANOSECONDS.toMillis(System.nanoTime()-start)));
        }
        Run finish(String stop) { return new Run(id, TOOL_BUDGET, steps.size(), stop, List.copyOf(steps)); }
    }

    private ProcessBuilder workerBuilder() {
        var builder = new ProcessBuilder(python, "-B", "-X", "utf8", script);
        // The worker receives model credentials and its private run pipe, never project or database credentials.
        builder.environment().keySet().removeIf(k -> !Set.of("PATH","SYSTEMROOT","WINDIR","TEMP","TMP",
            "SSL_CERT_FILE").contains(k.toUpperCase(Locale.ROOT)));
        policy.configure(builder);
        builder.redirectError(ProcessBuilder.Redirect.DISCARD);
        return builder;
    }
    private final class Worker implements AutoCloseable {
        final Process process;
        private final ScheduledExecutorService watchdog;
        private ScheduledFuture<?> timeout;

        private ModelPolicy.Lease lease;
        private int calls;
        private final long deadline=System.nanoTime()+TimeUnit.SECONDS.toNanos(150);
        private ScheduledFuture<?> activeCall;

        void grant(BufferedWriter writer,JsonNode call,String project,String account,String kind,ModelTrace.Run trace,
                   Runnable charge) throws IOException {
            int attempt=call.required("attempt").asInt();
            String instruction=call.required("instruction").asText();
            boolean delivery="code".equals(kind);
            if(lease!=null || ++calls>(delivery?4:2) || attempt<0 || attempt>1) throw new IOException("Model budget");
            while(true) {
                try {
                    lease=policy.authorize(project,kind,instruction,call.required("input"),account,Set.of(project));
                    break;
                } catch(ModelPolicy.Denied denied) {
                    if(trace!=null) trace.stage(denied.getMessage());
                    if(!delivery) {
                        String reason=switch(denied.getMessage()) {
                            case "quota-unavailable" -> "Redis 暂时不可用，无法取得共享模型额度";
                            case "quota-wait" -> "等待共享模型额度";
                            case "busy" -> "模型繁忙，请稍后继续";
                            default -> "外发许可或预算不足，请查阅已检索原文";
                        };
                        throw new WorkerStop(reason,denied.delay,attempt);
                    }
                    if(denied.delay<=0 || System.nanoTime()+TimeUnit.MILLISECONDS.toNanos(denied.delay)>=deadline)
                        throw new IOException("Model grant unavailable");
                    allowWait(denied.delay);
                    DeliveryRuns.event("model-quota","waiting",denied.delay,1,-1);
                    try {Thread.sleep(denied.delay);}
                    catch(InterruptedException e) {Thread.currentThread().interrupt();throw new IOException("Interrupted");}
                }
            }
            charge.run();
            if(trace!=null) trace.call(lease,instruction,attempt>0);
            activeCall=watchdog.schedule(process::destroyForcibly,policy.timeout+500L,TimeUnit.MILLISECONDS);
            send(writer,Map.of("accepted",true,"content",lease.content,"output",policy.output,"timeout",policy.timeout));
        }
        void release() {
            if(activeCall!=null) activeCall.cancel(false);
            if(lease!=null) lease.close();
            lease=null;
        }
        Worker() throws IOException {
            process=workerBuilder().start();
            watchdog=Executors.newSingleThreadScheduledExecutor();
            allowWait(0);
        }
        void allowWait(long millis) {
            if(timeout!=null) timeout.cancel(false);
            long delay=Math.min(Integer.MAX_VALUE,Math.max(0,millis));
            timeout=watchdog.schedule(process::destroyForcibly,delay+45000,TimeUnit.MILLISECONDS);
        }
        public void close() {
            watchdog.shutdownNow();
            release();
            if(process.isAlive()) process.destroyForcibly();
        }
    }
    record Judgement(Map<String,TaskInvestigation.Finding> findings,Map<String,List<String>> acceptance) {}
    Judgement investigateDelivery(ModelTrace.Run trace,String project,String account,List<String> requirements,List<TaskInvestigation.Change> changes,
                                  List<String> scenarios,List<Map<String,String>> tests,Map<String,String> target,Map<String,TaskInvestigation.Finding> prior) {
        try(var worker=new Worker()) {
            var process=worker.process;
            try(var writer=process.outputWriter(StandardCharsets.UTF_8);var reader=process.inputReader(StandardCharsets.UTF_8)) {
                String run=Objects.toString(DeliveryRuns.id(),UUID.randomUUID().toString());
                send(writer,Map.of("deliveryTask",true,"runId",run,"requirements",requirements,"changes",changes,"scenarios",scenarios,"tests",tests,"target",target,"prior",prior));
                String line;
                while((line=reader.readLine())!=null) {
                    var message=json.readTree(line);
                    if(!run.equals(message.path("runId").asText())) throw new IOException("Run mismatch");
                    String event=message.path("event").asText();
                    if("model-call".equals(event)) {
                        worker.grant(writer,message,project,account,"code",trace,
                            ()->DeliveryRuns.event("model","start",0,message.path("attempt").asInt()+1,-1));
                    }
                    if("step".equals(event)) {
                        String step=message.path("step").asText(), outcome=message.path("outcome").asText();
                        if("model".equals(step)) {
                            worker.release();
                            trace.usage(message.path("tokens"));
                            trace.stage(switch(outcome) {
                                case "ok" -> "model-complete";
                                case "retry" -> "retry";
                                default -> "model-error";
                            });
                        }
                        if(Set.of("model","impact","implementation","acceptance").contains(step) &&
                            Set.of("start","ok","retry","failed").contains(outcome))
                            DeliveryRuns.event(step,outcome,message.path("ms").asLong(),message.path("attempt").asInt(1),message.path("tokens").asLong(-1));
                    }
                    if("model-timeout".equals(message.path("failure").asText())) trace.stage("timeout");
                    if(message.path("findings").isObject()) {
                        var results=new HashMap<String,TaskInvestigation.Finding>();
                        for(String scenario:requirements) {
                            var finding=message.path("findings").path(scenario);
                            if(finding.isObject()) results.put(scenario,new TaskInvestigation.Finding(finding.path("status").asText(),
                                finding.path("path").asText(),finding.path("quote").asText()));
                        }
                        var acceptance=new HashMap<String,List<String>>();
                        for(String scenario:scenarios) {
                            var group=message.path("acceptance").path(scenario);
                            if(group.isArray()) {
                                var ids=new ArrayList<String>();group.forEach(node->ids.add(node.asText()));
                                acceptance.put(scenario,List.copyOf(ids));
                            }
                        }
                        return new Judgement(results,acceptance);
                    }
                }
            }
        } catch(IOException ignored) { /* Report a bounded failure without worker input or stderr. */ }
        throw new org.springframework.web.server.ResponseStatusException(org.springframework.http.HttpStatus.SERVICE_UNAVAILABLE,"交付核对工作进程中断");
    }
    record Plan(String topic,String scope,String intent) {}
    record FollowUp(String previousId,String query,String previousEnvironment,boolean reason,boolean historical,
                    String askedAt,long arrivalOrder) {
        // Wall clocks can give consecutive requests the exact same instant. Keep a
        // tie-breaker in the saved payload, separate from the historical evidence cutoff.
        private static final java.util.concurrent.atomic.AtomicLong arrivals=new java.util.concurrent.atomic.AtomicLong();
        FollowUp(String previousId,String query,String previousEnvironment,boolean reason,boolean historical) {
            this(previousId,query,previousEnvironment,reason,historical,java.time.Instant.now().toString(),arrivals.incrementAndGet());
        }
    }
    record Investigation(Plan plan,ApprovalHistory.Answer answer,ProjectEvidence.Scope scope,FollowUp followUp,String depth,DeepInvestigation.Findings findings) {
        Investigation(Plan plan,ApprovalHistory.Answer answer,ProjectEvidence.Scope scope,FollowUp followUp,String depth) {
            this(plan,answer,scope,followUp,depth,null);
        }
        Investigation(Plan plan,ApprovalHistory.Answer answer,ProjectEvidence.Scope scope,FollowUp followUp) {
            this(plan,answer,scope,followUp,null);
        }
        Investigation(Plan plan,ApprovalHistory.Answer answer) {this(plan,answer,ProjectEvidence.Scope.ALL,null);}
        String query(String question) {return followUp==null?question:followUp.query;}
    }
    static class WorkerStop extends RuntimeException {
        final long delay;
        final int retries;
        WorkerStop(String reason,long delay,int retries) {super(reason);this.delay=delay;this.retries=retries;}
    }
    record ToolStep(String phase,String next,Plan plan) {}
    // Keep reading lease renewals even while the caller is blocked on a GitLab tool.
    private BlockingQueue<JsonNode> workerMessages(BufferedReader reader,Runnable renew,Process process) {
        var messages=new LinkedBlockingQueue<JsonNode>();
        var pump=new Thread(()->{
            try {
                String line;
                while((line=reader.readLine())!=null) {
                    var call=json.readTree(line);
                    if("renew".equals(call.path("event").asText())) renew.run();
                    else messages.put(call);
                }
            } catch(IOException | RuntimeException ex) {process.destroyForcibly();}
            catch(InterruptedException ex) {Thread.currentThread().interrupt();}
            finally {messages.add(json.nullNode());}
        },"inquiry-worker-pipe");
        pump.setDaemon(true);
        pump.start();
        return messages;
    }
    private final Map<String,Process> active = new ConcurrentHashMap<>();

    void stop(String lease) {
        if (lease == null) return;
        var process = active.get(lease);
        if (process != null) process.destroyForcibly();
    }

    String investigate(String project,String account,String lease,ModelTrace.Run trace,java.util.function.Supplier<Map<String,Object>> claim,Runnable renew,
                       java.util.function.IntConsumer charge,java.util.function.Function<ToolStep,Map<String,Object>> step) {
        try(var worker=new Worker()) {
            var process=worker.process;
            active.put(lease,process);
            try(var writer=process.outputWriter(StandardCharsets.UTF_8); var reader=process.inputReader(StandardCharsets.UTF_8)) {
                send(writer,Map.of("projectHistory",true));
                String hello=reader.readLine();
                if(hello==null || !"claim".equals(json.readTree(hello).path("event").asText())) throw new IOException("missing worker claim");
                var initial=claim.get();
                send(writer,initial);
                String expectedPhase=(String)initial.get("phase");
                if(initial.containsKey("skip")) return "";

                try {
                    var messages=workerMessages(reader,renew,process);
                    while(true) {
                        var call=messages.take();
                        if(call.isNull()) break;
                        if("model-call".equals(call.path("event").asText())) {
                            var input=call.path("input");
                            if(!"plan".equals(expectedPhase) || input.size()!=2 ||
                                !"project-history".equals(input.path("task").textValue()) ||
                                !Objects.equals(initial.get("question"),input.path("question").textValue()))
                                throw new WorkerStop("工具参数与本轮问题不符",0,0);
                            worker.grant(writer,call,project,account,"question",trace,()->charge.accept(call.required("attempt").asInt()));
                            continue;
                        }
                        if("step".equals(call.path("event").asText())) {
                            worker.release();
                            trace.usage(call.path("tokens"));
                            trace.stage(switch(call.path("outcome").asText()) {
                                case "ok" -> "model-complete";
                                case "retry" -> "retry";
                                default -> "model-error";
                            });
                            continue;
                        }
                        if(call.has("failure")) {
                            trace.stage("model-timeout".equals(call.path("failure").asText())?"timeout":"model-unavailable");
                            String reason=switch(call.path("failure").asText()) {
                                case "quota-wait" -> "等待共享模型额度";
                                case "quota-unavailable" -> "Redis 暂时不可用，无法取得共享模型额度";
                                case "model-timeout" -> "模型调用超时";
                                default -> "模型暂时不可用";
                            };
                            throw new WorkerStop(reason,call.path("failure").asText().equals("quota-wait")?
                                Math.max(1,call.path("retryAfterMs").asLong()):0,call.path("retries").asInt());
                        }
                        if(call.has("result")) return call.path("result").asText();
                        var result=call.path("plan");
                        String next=switch(expectedPhase) {
                            case "sources" -> "plan";
                            case "plan" -> "verify";
                            case "verify" -> "done";
                            default -> throw new WorkerStop("工具调用已结束",0,0);
                        };
                        if(!expectedPhase.equals(call.path("tool").textValue()) || !next.equals(call.path("next").textValue())
                                || call.size()!=3 || !result.isObject() || result.size()!=3 || !result.path("topic").isTextual()
                                || result.path("topic").textValue().length()>500)
                            throw new WorkerStop("工具参数与检查点不符",0,0);
                        if(Set.of("","正式环境","沙箱").contains(result.path("scope").asText()) &&
                            Set.of("decision","code","reason").contains(result.path("intent").asText())) {
                            var plan=json.treeToValue(result,Plan.class);
                            var reply=step.apply(new ToolStep(expectedPhase,next,plan));
                            expectedPhase=Boolean.TRUE.equals(reply.get("localAnswer"))?"done":next;
                            send(writer,reply);
                            continue;
                        }
                        break;
                    }
                } finally {process.destroyForcibly();}
            }
        } catch(InterruptedException e) {Thread.currentThread().interrupt();}
        catch(IOException e) { /* Present a bounded interruption, without logging private questions. */ }
        finally { active.remove(lease); }
        throw new WorkerStop("工作进程中断",0,0);
    }
    Turn ask(String member, Snapshot snapshot, String question, Turn previous) {
        var trace = new Trace();
        var previousScope = previous == null ? "" : previous.scope();
        var previousTopic = previous == null ? "" : previous.topic();
        long start = System.nanoTime();
        try (var active=new Worker()) {
            var worker=active.process;
            try (var writer = worker.outputWriter(StandardCharsets.UTF_8);
                 var reader = worker.inputReader(StandardCharsets.UTF_8)) {
                send(writer, Map.of("question", question, "previousScope", previousScope, "previousTopic", previousTopic));
                String line;
                while ((line = reader.readLine()) != null) {
                    JsonNode message = json.readTree(line);
                    if ("quota-wait".equals(message.path("event").asText())) {
                        active.allowWait(message.path("delay").asLong());
                        continue;
                    }
                    if ("model-call".equals(message.path("event").asText())) {
                        try { active.grant(writer,message,"payment-replay",member,"question",null,()->{}); }
                        catch(WorkerStop stop) {return interrupted(question,snapshot,trace,"quota-unavailable");}
                        continue;
                    }
                    if ("step".equals(message.path("event").asText())) {
                        active.release();
                        continue;
                    }
                    if (message.has("failure")) {
                        String reason = message.path("failure").asText();
                        if (!Set.of("model-timeout","model-unavailable","model-configuration","model-response","quota-unavailable").contains(reason))
                            reason = "interrupted";
                        return interrupted(question, snapshot, trace, reason);
                    }
                    if (message.has("result"))
                        return verify(member, snapshot, question, previousScope, trace, message.required("result"));
                    if (trace.steps.size() >= TOOL_BUDGET)
                        return interrupted(question, snapshot, trace, "budget");
                    String kind = message.path("kind").asText();
                    if (!"evidence".equals(message.path("tool").asText()) || !KINDS.contains(kind))
                        throw new IOException("Unknown evidence request");
                    long callStart = System.nanoTime();
                    var records = store.find(member, snapshot, message.path("topic").asText(),
                        message.path("scope").asText(), kind, message.path("version").asText());
                    trace.record(kind, records, callStart);
                    send(writer, records);
                }
            }
        } catch (IOException | IllegalArgumentException e) {
            // Persist a bounded failure without logging questions, evidence or credentials.
        }
        String reason = TimeUnit.NANOSECONDS.toSeconds(System.nanoTime()-start) >= 45 ? "timeout" : "interrupted";
        return interrupted(question, snapshot, trace, reason);
    }
    private void send(BufferedWriter writer, Object value) throws IOException {
        writer.write(json.writeValueAsString(value));
        writer.newLine();
        writer.flush();
    }
    private Turn interrupted(String question, Snapshot snapshot, Trace trace, String stop) {
        return new Turn(question, "查证中断。请查看运行记录，检查工作进程与模型连接后重新提问。", "", "",
            snapshot, List.of(), trace.finish(stop));
    }
    private Turn verify(String member, Snapshot snapshot, String question, String previousScope,
                        Trace trace, JsonNode result) throws IOException {
        String scope = result.path("scope").asText();
        String topic = result.path("topic").asText();
        if (!Set.of("正式环境","沙箱").contains(scope) || !result.path("sources").isArray())
            throw new IOException("Invalid result");
        var evidence = new ArrayList<Source>();
        for (var ref : result.get("sources")) {
            if (!trace.observed.containsKey(ref.asText())) throw new IOException("Unobserved source");
            var source = store.source(member, snapshot, ref.asText());
            if (!source.scope().equals(scope) || !source.topic().equals(topic)) throw new IOException("Scope mismatch");
            if (!evidence.contains(source)) evidence.add(source);
        }
        var spec = evidence.stream().filter(s -> s.kind().equals("spec")).findFirst();
        if (spec.isPresent() && evidence.stream().anyMatch(s -> !spec.get().version().equals(s.version())))
            throw new IOException("Version mismatch");
        String prefix = previousScope.isEmpty() || previousScope.equals(scope) ? ""
            : "上一条回答适用于" + previousScope + "。本次按" + scope + "重新查证。";
        if (spec.isEmpty()) {
            String missing = TOPIC.equals(topic) ? "无法确认" + scope + "获批的重试次数。" : "未找到与问题对应的获批要求。";
            return new Turn(question, prefix + "在当前可读资料中，" + missing, topic, scope, snapshot, List.of(), trace.finish("insufficient"));
        }
        var rule = evidence.stream().filter(s -> s.kind().equals("rule")).findFirst();
        long count = evidence.stream().filter(s -> s.kind().equals("approval")).map(Source::reviewer)
            .filter(Objects::nonNull).distinct().count();
        Integer required = rule.map(Source::required).orElse(null);
        boolean approved = required != null && required > 0 && count >= required;
        String answer;
        if (approved) answer = "已获批：" + spec.get().text();
        else {
            answer = "能查到提议，无法确认已获批。提议原文：" + spec.get().text();
            if (count > 0) answer += " 已有 " + count + " 人批准，" + (required == null ? "审批要求未明。" : "还差 " + (required-count) + " 人。");
        }
        String stop = approved ? "verified" : "insufficient";
        if ("reason".equals(result.path("intent").asText())) {
            var adoption = evidence.stream().filter(s -> s.kind().equals("adoption")).findFirst();
            var discussion = evidence.stream().filter(s -> s.kind().equals("discussion")).findFirst();
            if (adoption.isPresent()) answer += " 票据记录的采纳理由：" + adoption.get().text();
            else {
                answer += discussion.map(s -> " 讨论中提到：" + s.text()).orElse("") + " 最终采纳原因未明确。";
                if (approved) stop = "reason-unconfirmed";
            }
        }
        return new Turn(question, prefix + answer, topic, scope, snapshot, evidence.stream().map(s -> s.cite(snapshot)).toList(),
            trace.finish(stop));
    }

    Turn misquoted(String member, Snapshot snapshot) {
        var trace = new Trace();
        var records = new ArrayList<Source>();
        for (String kind : List.of("spec", "rule", "approval")) {
            long start = System.nanoTime();
            var found = store.find(member, snapshot, TOPIC, "沙箱", kind, "pay-sandbox-v5");
            trace.record(kind, found, start);
            records.addAll(found);
        }
        var spec = records.stream().filter(s -> s.kind().equals("spec")).findFirst();
        return new Turn("支付失败后最多重试几次？", spec.map(Source::text).orElse("当前没有可读原文。"), TOPIC,
            "沙箱", snapshot, records.stream().map(s -> s.cite(snapshot)).toList(), trace.finish("historical-replay"));
    }
}
