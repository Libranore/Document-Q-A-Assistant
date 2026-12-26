package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpSession;
import java.io.IOException;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicReference;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.NOT_FOUND;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
class InquiryUpdates {
    private record Watch(String project,String account,String key,HttpSession session,AtomicReference<String> version) {}
    private final Map<SseEmitter,Watch> streams=new ConcurrentHashMap<>();
    private final DeliveryDatabase data;
    private final InquiryRuns runs;
    private final PrivateProjects projects;

    InquiryUpdates(DeliveryDatabase data,InquiryRuns runs,PrivateProjects projects) {
        this.data=data;
        this.runs=runs;
        this.projects=projects;
    }

    @GetMapping(value="/api/projects/{project}/conversations/{key}/events",produces="text/event-stream")
    SseEmitter events(@PathVariable String project,@PathVariable String key,HttpServletRequest request) {
        String account=Accounts.current(request);
        projects.require(project,account);
        if(data.db.queryForObject("select count(*) from delivery_chat where project=? and account=? and id=?",
                Integer.class,project,account,key)==0) throw new ResponseStatusException(NOT_FOUND);
        var stream=new SseEmitter(60000L);
        var watch=new Watch(project,account,key,request.getSession(false),new AtomicReference<>());
        stream.onCompletion(()->streams.remove(stream));
        stream.onTimeout(()->streams.remove(stream));
        stream.onError(error->streams.remove(stream));
        streams.put(stream,watch);
        publish(stream,watch);
        return stream;
    }

    // Send only progress. The client reopens the cited answer under current permissions.
    private void publish(SseEmitter stream,Watch watch) {
        try {
            if(!watch.account.equals(watch.session.getAttribute("account"))) throw new IllegalStateException();
            projects.require(watch.project,watch.account);
            var state=runs.progress(watch.key);
            String version=state.status()+"-"+state.completed().size()+"-"+state.calls();
            if(version.equals(watch.version.getAndSet(version))) return;
            stream.send(SseEmitter.event().name("progress").id(version).data(state));
            if(!state.status().equals("running") && !state.status().equals("waiting")) {
                streams.remove(stream);
                stream.complete();
            }
        } catch(IOException | IllegalStateException | ResponseStatusException error) {
            streams.remove(stream);
            stream.complete();
        }
    }

    @Scheduled(fixedDelay=1000)
    void updates() {
        streams.forEach(this::publish);
    }
}
