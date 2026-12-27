package local.workspace.delivery;

import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.List;
import java.util.Map;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;
import static local.workspace.delivery.DeliveryTasks.*;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
@RequestMapping("/api/workbench/projects/{project}/tasks/{id}")
class WorkbenchReport {
    private final DeliveryTasks tasks;
    private final PrivateProjects projects;
    private final RepositorySync sync;

    WorkbenchReport(DeliveryTasks tasks,PrivateProjects projects,RepositorySync sync) {
        this.tasks=tasks;
        this.projects=projects;
        this.sync=sync;
    }

    // Hash only the caller's projected evidence. Never serialize another viewer's stored report.
    private String access(String project,String account,View view) {
        projects.require(project,account);
        if(view.status()==Status.DRAFT) throw new ResponseStatusException(CONFLICT);
        return EvidenceSearch.digest(sync.encode(List.of(project,account,view)));
    }

    @PostMapping("/report")
    View open(@PathVariable String project,@PathVariable String id,
              HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        var view=tasks.inspect(project,id,account,response,true);
        response.setHeader("X-Report-Access",access(project,account,view));
        return view;
    }

    // Reapply source visibility without running an investigation or recording a new snapshot.
    @GetMapping("/report/access")
    Map<String,String> check(@PathVariable String project,@PathVariable String id,
                             HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        return Map.of("access",access(project,account,tasks.inspect(project,id,account,response,false)));
    }

    @PostMapping("/read")
    View read(@PathVariable String project,@PathVariable String id,@RequestBody(required=false) JsonNode body,
              HttpServletRequest request,HttpServletResponse response) {
        return confirm(project,id,body,request,response,false);
    }

    @PostMapping("/complete")
    View complete(@PathVariable String project,@PathVariable String id,@RequestBody(required=false) JsonNode body,
                  HttpServletRequest request,HttpServletResponse response) {
        return confirm(project,id,body,request,response,true);
    }

    private View confirm(String project,String id,JsonNode body,HttpServletRequest request,
                         HttpServletResponse response,boolean complete) {
        String account=Accounts.current(request);
        var view=tasks.confirm(project,id,Confirmation.parse(body),request,response,complete);
        response.setHeader("X-Report-Access",access(project,account,view));
        return view;
    }

    @ExceptionHandler(StaleReport.class)
    @ResponseStatus(CONFLICT)
    Map<String,String> stale() {return tasks.staleReport();}
}
