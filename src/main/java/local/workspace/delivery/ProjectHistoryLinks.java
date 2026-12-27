package local.workspace.delivery;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

// One explicit reference per private conversation. It is never a follow-up edge or model input.
@RestController
@RequestMapping("/api/projects/{project}/conversations/{key}/reference")
@ConditionalOnProperty(name="delivery.jdbc-url")
class ProjectHistoryLinks {
    private final DeliveryDatabase data;
    private final PrivateProjects projects;
    private final InquiryRuns runs;
    private final RepositorySync sync;
    private final ProjectQuestions questions;

    ProjectHistoryLinks(DeliveryDatabase data,PrivateProjects projects,InquiryRuns runs,
                        RepositorySync sync,ProjectQuestions questions) {
        this.data=data;
        this.projects=projects;
        this.runs=runs;
        this.sync=sync;
        this.questions=questions;
    }

    record Link(String source) {}

    private JsonNode payload(String project,String account,String key) {
        String payload=data.db.queryForList("select payload from delivery_chat where project=? and account=? and id=?",
            String.class,project,account,key).stream().findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
        return sync.decode(payload,new TypeReference<JsonNode>(){});
    }

    private String root(String project,String account,String key) {
        var visited=new HashSet<String>();
        while(visited.add(key)) {
            String previous=payload(project,account,key).path("followUp").path("previousId").asText(null);
            if(previous==null) return key;
            key=previous;
        }
        throw new ResponseStatusException(CONFLICT);
    }

    record Anchor(String source,UUID version) {}

    private Anchor anchor(String root) {
        return data.db.query("select source_id,link_version from project_history_link where root_id=?",
            (rs,i)->new Anchor(rs.getString(1),rs.getObject(2,UUID.class)),root).stream().findFirst().orElse(null);
    }

    private ProjectQuestions.Chat verified(String project,String key,HttpServletRequest request,HttpServletResponse response) {
        var chat=questions.conversation(project,key,request,response);
        var saved=payload(project,Accounts.current(request),key);
        var refs=(saved.has("answer")?saved.get("answer"):saved).path("citations");
        if(!chat.run().status().equals("complete") || chat.question().equals("所选资料不可读") ||
            (saved.has("deliveryTasks") ? chat.deliverySources().isEmpty() :
                chat.citations().isEmpty() || chat.citations().size()!=refs.size()))
            throw new ResponseStatusException(CONFLICT);
        return chat;
    }

    @PostMapping
    @ResponseStatus(NO_CONTENT)
    void link(@PathVariable String project,@PathVariable String key,@RequestBody Link link,
              HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        if(link.source==null || link.source.isBlank()) throw new ResponseStatusException(BAD_REQUEST);
        root(project,account,key);
        verified(project,link.source,request,response);
        data.tx.executeWithoutResult(tx->{
            GitLabReadGuard.lockAndRequireCurrent(request,sync.personal,account);
            runs.guardParent(project,account,key);
            String root=root(project,account,key);
            if(root.equals(root(project,account,link.source))) throw new ResponseStatusException(CONFLICT);
            if(anchor(root)!=null) throw new ResponseStatusException(CONFLICT);
            data.db.update("insert into project_history_link(root_id,source_id) values(?,?)",root,link.source);
        });
    }

    @GetMapping
    ResponseEntity<ProjectQuestions.Chat> read(@PathVariable String project,@PathVariable String key,
                                              HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        String root=root(project,account,key);
        var anchor=anchor(root);
        if(anchor==null) return ResponseEntity.noContent().build();
        ProjectQuestions.Chat chat;
        try {
            chat=verified(project,anchor.source,request,response);
        } catch(ResponseStatusException e) {
            if(e.getStatusCode()!=NOT_FOUND && e.getStatusCode()!=CONFLICT && e.getStatusCode()!=FORBIDDEN) throw e;
            chat=null;
        }
        projects.require(project,account);
        if(!account.equals(Accounts.current(request)) || !anchor.equals(anchor(root))) throw new ResponseStatusException(CONFLICT);
        return ResponseEntity.status(chat==null?CONFLICT:OK)
            .header("X-History-Link-Version",anchor.version.toString()).body(chat);
    }

    @DeleteMapping
    @ResponseStatus(NO_CONTENT)
    void unlink(@PathVariable String project,@PathVariable String key,HttpServletRequest request,
                @RequestHeader(value="X-History-Link-Version",required=false) UUID version) {
        String account=Accounts.current(request);
        data.tx.executeWithoutResult(tx->{
            runs.guardParent(project,account,key);
            if(version==null || data.db.update("delete from project_history_link where root_id=? and link_version=?",
                root(project,account,key),version)!=1) throw new ResponseStatusException(PRECONDITION_FAILED);
        });
    }
}
