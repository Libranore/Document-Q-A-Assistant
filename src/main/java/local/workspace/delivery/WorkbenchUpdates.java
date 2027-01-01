package local.workspace.delivery;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.servlet.http.HttpServletRequest;
import java.util.*;
import java.util.function.Supplier;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

// Fixed, read-only projections. A client's revision is never an authorization or a cursor.
@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
class WorkbenchUpdates {
    private final WorkbenchTodos todos;
    private final Notifications notifications;
    private final JobCenter jobs;
    private final ProjectOverview activity;
    private final WorkbenchSummary overview;
    private final ObjectMapper codec;

    WorkbenchUpdates(WorkbenchTodos todos,Notifications notifications,JobCenter jobs,
                     ProjectOverview activity,WorkbenchSummary overview,ObjectMapper codec) {
        this.todos=todos;
        this.notifications=notifications;
        this.jobs=jobs;
        this.activity=activity;
        this.overview=overview;
        this.codec=codec;
    }

    record Todos(WorkbenchTodos.Filter filter,String project,String source,String priority,String cursor) {}
    record Inbox(String cursor,boolean unreadOnly,boolean snoozedOnly) {}
    record Activity(String project,ProjectOverview.Window window) {}
    record Overview(String project,String cursor) {}
    record Jobs() {}
    record Poll(Map<String,String> known,Todos todos,Inbox notifications,Activity activity,Overview overview,Jobs jobs) {}

    @PostMapping("/api/workbench/updates")
    Map<String,Object> updates(@RequestBody Poll poll,HttpServletRequest request) {
        var scope=activity.check(request,null,null);
        var result=new LinkedHashMap<String,Object>();
        var t=poll.todos;
        var inbox=poll.notifications;
        if(t!=null) read(poll,result,"todos",()->todos.list(Objects.requireNonNullElse(t.filter,WorkbenchTodos.Filter.all),
            t.project,Objects.requireNonNullElse(t.source,"all"),Objects.requireNonNullElse(t.priority,"all"),t.cursor,request));
        if(inbox!=null) read(poll,result,"notifications",()->notifications.list(inbox.cursor,inbox.unreadOnly,inbox.snoozedOnly,request));
        if(poll.jobs!=null) read(poll,result,"jobs",()->jobs.list(request));
        if(poll.overview!=null) read(poll,result,"overview",()->overview.overview(poll.overview.project,poll.overview.cursor,request));
        if(poll.activity!=null) read(poll,result,"activity",()->activity.check(request,poll.activity.project,
            Objects.requireNonNullElse(poll.activity.window,ProjectOverview.Window.today)));
        if(!scope.equals(activity.check(request,null,null)))
            throw new ResponseStatusException(org.springframework.http.HttpStatus.CONFLICT);
        return result;
    }

    private void read(Poll poll,Map<String,Object> result,String key,Supplier<Object> load) {
        try {
            Object value=load.get();
            // The projection includes presentation order and coverage. Ignore only the read time.
            var comparable=codec.valueToTree(value);
            if(comparable instanceof ObjectNode fields) fields.remove("asOf");
            String revision=EvidenceSearch.digest(comparable.toString());
            if(poll.known==null || !revision.equals(poll.known.get(key)))
                result.put(key,Map.of("revision",revision,"value",value));
        } catch(ResponseStatusException e) {
            // An expired cursor must not suppress unrelated counters.
            if(e.getStatusCode().is5xxServerError() || e.getStatusCode().value()==401) throw e;
            result.put(key,Map.of("error",e.getStatusCode().value()));
        }
    }
}
