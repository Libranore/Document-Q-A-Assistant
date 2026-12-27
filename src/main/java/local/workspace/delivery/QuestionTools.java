package local.workspace.delivery;

import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.TimeUnit;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

import static org.springframework.http.HttpStatus.*;
import static local.workspace.delivery.ProjectEvidence.*;

// Each POST is a single explicit user selection. No tool reads instructions out of a document.
@RestController
@RequestMapping("/api/projects/{project}/questions/tools")
@ConditionalOnProperty(name="delivery.jdbc-url")
class QuestionTools {
    record Tool(String name, List<String> input, String output, String permission, String dependencies,
                int timeoutMs, int limit, boolean parallel, String sideEffects, List<String> trace) {
        Tool(String name, String input, String output, String permission, String dependencies) {
            this(name, input.isEmpty() ? List.of() : List.of(input.split(",")), output, permission, dependencies,
                30000, 1, false, "none", List.of("name", "elapsedMs", "status"));
        }
    }

    private static final List<Tool> CATALOG = List.of(
        new Tool("manual", "document,version", "版本原文", "项目成员和共享版本", "当前共享状态"),
        new Tool("compare", "document,version,otherVersion", "两版原文", "同一文档的两个可读版本", "当前共享状态"),
        new Tool("issue", "repositoryId,issue,revision", "工单标题和正文", "本人可读工单", "已关联仓库和原文摘要"),
        new Tool("mr", "repositoryId,mr,sha", "提交原文", "本人可读合并请求", "已关联仓库和精确提交"),
        new Tool("tests", "task,revision", "按场景的测试证据", "本人可见的报告修订", "已核对提交的报告"),
        new Tool("delivery", "task,revision", "交付快照", "本人可见的报告修订", "已核对提交的报告"),
        new Tool("activity", "", "本周项目动态", "当前项目成员", "可见事件"),
        new Tool("todos", "", "本人待办", "本人职责", "当前项目成员身份"),
        new Tool("history", "conversation,consent", "非正式上下文", "本人逐次明确选择", "原会话和当前可读依据")
    );

    private final PrivateProjects projects;
    private final ProjectEvidence evidence;
    private final ProjectQuestions questions;
    private final WorkbenchTodos todos;
    private final ProjectOverview overview;
    private final DeliveryTasks tasks;

    QuestionTools(PrivateProjects projects, ProjectEvidence evidence, ProjectQuestions questions,
                  WorkbenchTodos todos, ProjectOverview overview, DeliveryTasks tasks) {
        this.projects = projects;
        this.evidence = evidence;
        this.questions = questions;
        this.todos = todos;
        this.overview = overview;
        this.tasks = tasks;
    }

    @GetMapping
    List<Tool> catalog(@PathVariable String project, HttpServletRequest request, HttpServletResponse response) {
        response.setHeader("Cache-Control", "no-store");
        projects.require(project, Accounts.current(request));
        return CATALOG;
    }

    @PostMapping("/{name}")
    Object execute(@PathVariable String project, @PathVariable String name, @RequestBody JsonNode input,
                   HttpServletRequest request, HttpServletResponse response) {
        long start = System.nanoTime();
        String account = Accounts.current(request);
        var tool = catalog(project, request, response).stream().filter(t -> t.name.equals(name))
            .findFirst().orElseThrow(QuestionTools::invalid);
        if (!input.isObject() || input.size() != tool.input.size() || !tool.input.stream().allMatch(input::hasNonNull))
            throw invalid();

        request.setAttribute(QuestionTools.class.getName(), start + TimeUnit.MILLISECONDS.toNanos(tool.timeoutMs));
        Object result = switch (name) {
            case "manual", "compare" -> {
                UUID document = uuid(input, "document");
                var pages = new ArrayList<Page>();
                pages.add(new Page(document, number(input, "version")));
                if (name.equals("compare")) {
                    pages.add(new Page(document, number(input, "otherVersion")));
                    if (pages.get(0).equals(pages.get(1))) throw invalid();
                }
                yield selected(project, account, pages, List.of());
            }
            case "mr" -> selected(project, account, List.of(), List.of(
                new Merge(repository(input), number(input, "mr"), hash(input, "sha"))));
            case "issue" -> evidence.issueVersion(project, account, repository(input), number(input, "issue"), hash(input, "revision"));
            case "tests", "delivery" -> {
                String task = uuid(input, "task").toString();
                int revision = number(input, "revision");
                var view = tasks.inspect(project, task, account, response, false);
                if (view.target() == null) throw new ResponseStatusException(NOT_FOUND);
                var snapshot = view.snapshots().stream().filter(s -> s.revision() == revision && s.fullyVisible())
                    .findFirst().orElseThrow(() -> new ResponseStatusException(NOT_FOUND));
                yield name.equals("tests") ? snapshot.items() : snapshot;
            }
            case "activity" -> overview.weeklyChanges(project, account);
            case "todos" -> todos.list(WorkbenchTodos.Filter.all, project, "all", "all", null, request).items();
            case "history" -> {
                if (!input.get("consent").isBoolean() || !input.get("consent").booleanValue()) throw invalid();
                var chat = questions.conversation(project, uuid(input, "conversation").toString(), request, response);
                yield Map.of("formalEvidence", false, "question", chat.question(), "answer", chat.answer());
            }
            default -> throw invalid();
        };
        if (!account.equals(Accounts.current(request))) throw new ResponseStatusException(CONFLICT);
        projects.require(project, account);
        long elapsed = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);
        if (elapsed >= tool.timeoutMs) throw new ResponseStatusException(GATEWAY_TIMEOUT);
        response.setHeader("Server-Timing", name + ";dur=" + elapsed);
        return result;
    }

    private static Long deadline() {
        var context = org.springframework.web.context.request.RequestContextHolder.getRequestAttributes();
        return context == null ? null : (Long) context.getAttribute(QuestionTools.class.getName(), 0);
    }

    static boolean active() { return deadline() != null; }

    static void checkDeadline() {
        remaining(java.time.Duration.ZERO);
    }

    static java.time.Duration remaining(java.time.Duration maximum) {
        Long deadline = deadline();
        if (deadline == null) return maximum;
        long left = deadline - System.nanoTime();
        if (left <= 0 || Thread.currentThread().isInterrupted()) throw new ResponseStatusException(GATEWAY_TIMEOUT);
        return java.time.Duration.ofNanos(Math.min(left, maximum.toNanos()));
    }

    private List<ApprovalHistory.Document> selected(String project, String account, List<Page> pages, List<Merge> merges) {
        var scope = new Scope(null, null, null, null, null, null, pages, "strict", merges, null);
        return evidence.questionSources(project, account, Instant.now(), scope).documents();
    }

    private static ResponseStatusException invalid() { return new ResponseStatusException(BAD_REQUEST); }
    private static UUID uuid(JsonNode input, String key) {
        var value = input.get(key);
        if (!value.isTextual() || value.textValue().length() != 36) throw invalid();
        try { return UUID.fromString(value.textValue()); }
        catch (IllegalArgumentException e) { throw invalid(); }
    }
    private static int number(JsonNode input, String key) {
        var value = input.get(key);
        if (!value.isIntegralNumber() || !value.canConvertToInt() || value.intValue() < 1) throw invalid();
        return value.intValue();
    }
    private static long repository(JsonNode input) {
        var value = input.get("repositoryId");
        if (!value.isIntegralNumber() || !value.canConvertToLong() || value.longValue() < 1) throw invalid();
        return value.longValue();
    }
    private static String hash(JsonNode input, String key) {
        var value = input.get(key);
        if (!value.isTextual() || !value.textValue().matches("[a-f0-9]{40}|[a-f0-9]{64}")) throw invalid();
        return value.textValue();
    }
}
