package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
@RequestMapping("/api/workbench/briefs")
class BriefController {
    private final BriefJobs jobs;
    BriefController(BriefJobs jobs) {this.jobs=jobs;}

    @PostMapping(value="/refresh",consumes="application/json")
    ResponseEntity<BriefJobs.Status> refresh(@RequestBody BriefJobs.Scope input,HttpServletRequest request) {
        String account=Accounts.current(request);
        var status=jobs.refresh(account,input);
        if(!account.equals(Accounts.current(request))) throw new ResponseStatusException(CONFLICT);
        return ResponseEntity.status(status.state().equals("complete")?OK:ACCEPTED).body(status);
    }

    @GetMapping("/current")
    ResponseEntity<BriefJobs.Snapshot> current(@RequestParam(required=false) String project,@RequestParam ProjectOverview.Window window,
                                                @RequestParam(required=false) BriefJobs.Topic topic,HttpServletRequest request) {
        String account=Accounts.current(request);
        var status=jobs.latest(account,project,window,topic==null?BriefJobs.Topic.summary:topic);
        if(!account.equals(Accounts.current(request))) throw new ResponseStatusException(CONFLICT);
        // Original project clients expect 404 when no summary has been requested.
        if(project!=null && topic==null && status.isEmpty()) throw new ResponseStatusException(NOT_FOUND);
        return status.map(ResponseEntity::ok).orElseGet(()->ResponseEntity.noContent().build());
    }

    @PostMapping("/{jobId}/cancel")
    BriefJobs.Status cancel(@PathVariable String jobId,HttpServletRequest request) {
        return jobs.cancel(Accounts.current(request),jobId);
    }

    @GetMapping("/{jobId}")
    BriefJobs.Status status(@PathVariable String jobId,HttpServletRequest request) {
        String account=Accounts.current(request);
        var status=jobs.get(account,jobId);
        if(!account.equals(Accounts.current(request))) throw new ResponseStatusException(CONFLICT);
        return status;
    }
}
