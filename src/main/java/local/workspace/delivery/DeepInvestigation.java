package local.workspace.delivery;

import com.fasterxml.jackson.databind.JsonNode;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;
import static local.workspace.delivery.TaskInvestigation.*;
import static local.workspace.delivery.ProjectEvidence.Scope;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class DeepInvestigation {
    record Findings(String repository,String issueRevision,String sha,List<TestResult> tests,String gap) {}
    record Result(String text,List<DeliveryTasks.Citation> sources) {}
    private final RepositorySync sync;
    private final IssueEvidence issues;
    private final TaskInvestigation tasks;
    private final int calls;
    private final long timeout;
    private final ExecutorService readers=new ThreadPoolExecutor(2,2,0,TimeUnit.MILLISECONDS,new ArrayBlockingQueue<>(8));

    DeepInvestigation(RepositorySync sync,IssueEvidence issues,TaskInvestigation tasks,
                      @Value("${delivery.deep-call-budget:12}") int calls,
                      @Value("${delivery.deep-timeout-ms:30000}") long timeout) {
        this.sync=sync; this.issues=issues; this.tasks=tasks;
        if(calls<1 || calls>100 || timeout<1 || timeout>60000) throw new IllegalArgumentException("Invalid deep limits");
        this.calls=calls;this.timeout=timeout;
    }
    @jakarta.annotation.PreDestroy void close() { readers.shutdownNow(); }

    String budget(int steps) {
        return "预算上限 · 交付核查 "+calls+" 次读取 / "+timeout+" 毫秒，其他查证每轮 "+steps+" 步。";
    }

    static boolean delivery(DecisionInquiry.Investigation run) {
        var scope=run.scope();
        return "deep".equals(run.depth()) && !run.followUp().historical() && scope.mode()==null && scope.pages().isEmpty()
            && scope.mr()!=null && scope.issue()!=null && scope.path()==null
            && (scope.business()==null || scope.business().isBlank())
            && run.followUp().query().matches("(?s).*(交付|验收|测试).*");
    }

    // One invocation per HTTP read, including pagination, jobs and correction artifacts.
    // The caller's lease and the total budget are shared by both independent readers.
    private static final ThreadLocal<Budget> current=new ThreadLocal<>();
    static Duration beforeRead(Duration maximum) {
        var budget=current.get();
        return budget==null?maximum:budget.reserve(maximum);
    }
    private class Budget {
        final long deadline=System.nanoTime()+TimeUnit.MILLISECONDS.toNanos(timeout);
        final IntConsumer charge;
        int used;
        Budget(IntConsumer charge) {this.charge=charge;}
        synchronized Duration reserve(Duration maximum) {
            if(used>=calls) throw new ResponseStatusException(TOO_MANY_REQUESTS);
            left();
            charge.accept(++used);
            return Duration.ofNanos(Math.min(maximum.toNanos(),left()));
        }
        long left() {
            long left=deadline-System.nanoTime();
            if(left<=0 || Thread.currentThread().isInterrupted()) throw new ResponseStatusException(GATEWAY_TIMEOUT);
            return left;
        }
        <T> T read(Supplier<T> operation) {
            current.set(this);
            try {return operation.get();}
            finally {current.remove();}
        }
    }

    private static Findings missing(String reason) { return new Findings(null,null,null,List.of(),reason); }

    private static Set<String> scenarios(String body,Scope scope,String repository) {
        var selected=new DeliveryTasks.SelectedMerge(scope.repositoryId(),repository,scope.mr());
        List<Requirement> requirements;
        try {
            requirements=TaskInvestigation.requirements(body,List.of(selected),false);
        } catch(ResponseStatusException ex) {
            if(ex.getStatusCode()==UNPROCESSABLE_ENTITY) return Set.of();
            throw ex;
        }
        // Only include a scenario after its entire dependency chain is in scope.
        // Missing, cyclic and cross-MR dependencies never enter this set.
        var valid=new HashSet<String>();
        int previous;
        do {
            previous=valid.size();
            for(var req:requirements)
                if(!req.incomplete() && valid.containsAll(req.dependencies())) valid.add(req.text());
        } while(valid.size()>previous);
        return valid;
    }

    private static List<TestResult> forDisplay(List<TestResult> tests) {
        if(tests.size()<=12) return tests;
        // jobs() already pins environment, configuration and commit. Keep one
        // readable source for each outcome, with contradictory pairs first.
        var outcomes=new LinkedHashMap<String,Map<String,TestResult>>();
        for(var test:tests)
            outcomes.computeIfAbsent(test.scenario(),key->new LinkedHashMap<>()).putIfAbsent(test.outcome(),test);
        return outcomes.values().stream().sorted(Comparator.comparing(group->group.size()<2))
            .flatMap(group->group.values().stream()).limit(12).toList();
    }

    Findings investigate(String project,String account,Scope scope,String environment,IntConsumer charge,Runnable renew) {
        Long id=scope.repositoryId();
        if(id==null || id<1 || scope.issue()<=0 || scope.mr()<=0)
            return missing("需明确单个可读仓库、票据和 MR");
        var budget=new Budget(charge);
        Future<IssueEvidence.Version> requirement=null;
        try {
            var access=sync.verified(project,account,id);
            if(access==null || !access.healthy()) return missing("无法核实仓库权限");
            var target=new Target(access.repository(),scope.issue(),scope.mr(),
                "沙箱".equals(environment)?"sandbox":"production","");
            requirement=readers.submit(()->budget.read(()->issues.current(access,scope.issue())));
            var merge=budget.read(()->sync.git.get(access.token(),GitLab.mr(target.repository(),target.mr())));
            var issue=requirement.get(budget.left(),TimeUnit.NANOSECONDS);
            if(issue==null) return missing("票据不可读");
            String sha=merge.path("sha").asText("");
            if(!merge.path("iid").isIntegralNumber() || merge.path("iid").asLong()!=target.mr() ||
                !sha.matches("[0-9a-f]{40}|[0-9a-f]{64}")) return missing("无法核实 MR 最新提交");
            if(scope.branch()!=null && !scope.branch().isBlank() &&
                !scope.branch().equals(merge.path("source_branch").asText()) &&
                !scope.branch().equals(merge.path("target_branch").asText())) return missing("分支不匹配");
            // Test rows are advisory. Never promote a pipeline to a signed report.
            renew.run();
            budget.left();
            var verified=sync.verified(project,account,id);
            if(!same(access,verified)) return missing("仓库授权已变更");
            var live=budget.read(()->sync.git.optional(verified.token(),GitLab.mr(access.repository(),scope.mr())));
            if(!sha.equals(live.path("sha").asText())) return missing("最新提交已变化");
            var scenarios=scenarios(issue.body(),scope,access.repository());
            if(scenarios.isEmpty()) return missing("需求场景或其依赖与指定 MR 无法匹配");
            var tests=budget.read(()->tasks.jobs(target,verified.token(),sha)).stream()
                .filter(test->scenarios.contains(test.scenario()))
                .sorted(Comparator.comparing(test->!"fail".equals(test.outcome()))).toList();
            var finalIssue=budget.read(()->issues.current(verified,scope.issue()));
            var finalHead=budget.read(()->sync.git.optional(verified.token(),GitLab.mr(access.repository(),scope.mr())));
            if(finalIssue==null || !finalIssue.revision().equals(issue.revision()) ||
                !sha.equals(finalHead.path("sha").asText()) || !same(access,sync.verified(project,account,id)))
                throw new ResponseStatusException(CONFLICT,"证据已变化，请重新核对");
            budget.left();
            return new Findings(access.repository(),issue.revision(),sha,forDisplay(tests),
                tests.size()>12?"测试记录较长，展示已截断，优先列出冲突证据":"");
        } catch(ExecutionException | ResponseStatusException | RejectedExecutionException ex) {
            Throwable cause=ex instanceof ExecutionException?ex.getCause():ex;
            if(cause instanceof ResponseStatusException error) {
                if(error.getStatusCode()==CONFLICT) throw error;
                if(error.getStatusCode()==TOO_MANY_REQUESTS) return missing("调用预算耗尽");
                if(error.getStatusCode()==GATEWAY_TIMEOUT) return missing("查证超时");
            }
            return missing("部分读取失败");
        } catch(InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new ResponseStatusException(CONFLICT);
        } catch(TimeoutException ex) {
            return missing("查证超时");
        } finally {
            if(requirement!=null) requirement.cancel(true);
        }
    }

    private boolean same(RepositorySync.Access before,RepositorySync.Access after) {
        return after!=null && after.healthy() && after.token().equals(before.token()) && after.generation().equals(before.generation());
    }

    // History only validates pinned objects. It cannot initiate another pipeline search.
    Result display(String project,String account,Scope scope,Findings result) {
        if(result==null) return new Result("尚无已核实的可读原文。",List.of());
        if(result.sha()==null) return new Result(result.gap()+"，未核实匹配测试与交付条件。部署未知。",List.of());
        var unavailable=new Result("原始权限或版本已变化，测试与交付条件未核实。",List.of());
        var access=sync.verified(project,account,scope.repositoryId());
        if(access==null || !access.healthy() || !access.repository().equals(result.repository())) return unavailable;
        var issue=issues.current(access,scope.issue());
        if(issue==null || !issue.revision().equals(result.issueRevision())) return unavailable;
        var merge=sync.git.optional(access.token(),GitLab.mr(access.repository(),scope.mr()));
        if(!result.sha().equals(merge.path("sha").asText())) return unavailable;
        var valid=scenarios(issue.body(),scope,access.repository());
        if(result.tests().stream().anyMatch(test->!valid.contains(test.scenario()))) return unavailable;
        var links=new LinkedHashSet<DeliveryTasks.Citation>();
        String root=sync.git.host+"/"+access.repository()+"/-/";
        links.add(new DeliveryTasks.Citation(root+"issues/"+scope.issue(),"票据 #"+scope.issue()+" · "+issue.title()));
        links.add(new DeliveryTasks.Citation(root+"merge_requests/"+scope.mr(),"MR !"+scope.mr()+" · "+result.sha()));
        var artifacts=new HashMap<String,JsonNode>();
        var outcomes=new LinkedHashMap<String,Set<String>>();
        for(var test:result.tests()) {
            var source=test.source();
            if(!source.matches(artifacts.computeIfAbsent(source.endpoint(),url->sync.git.optional(access.token(),url)))) return unavailable;
            outcomes.computeIfAbsent(test.environment()+" · "+test.scenario(),k->new HashSet<>()).add(test.outcome());
            links.add(new DeliveryTasks.Citation(source.url(),"构建原文 · "+test.scenario()+" · "+test.outcome()));
        }
        if(!same(access,sync.verified(project,account,scope.repositoryId()))) return unavailable;
        var lines=new ArrayList<String>();
        lines.add("MR 最新提交 "+result.sha()+" · 按"+(result.tests().isEmpty()?"指定或默认生产":result.tests().get(0).environment())+"环境、默认配置核对");
        if(!result.gap().isEmpty()) lines.add(result.gap());
        outcomes.forEach((key,values)->lines.add(key+" · "+(values.size()>1?"测试冲突":values.contains("fail")?"测试失败":"测试通过")));
        if(outcomes.isEmpty()) lines.add("未核实与票据和最新提交匹配的测试。");
        lines.add("审批与实现覆盖未核实，不能确认具备交付条件。部署未知。");
        return new Result(String.join("\n",lines),List.copyOf(links));
    }
}
