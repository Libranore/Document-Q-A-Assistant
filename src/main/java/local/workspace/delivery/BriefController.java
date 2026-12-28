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
    BriefJobs.Status current(@RequestParam(required=false) String project,@RequestParam ProjectOverview.Window window,
                             HttpServletRequest request) {
        String account=Accounts.current(request);
        var status=jobs.latest(account,project,window);
        if(!account.equals(Accounts.current(request))) throw new ResponseStatusException(CONFLICT);
        return status;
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
