package local.workspace.delivery;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.*;
import jakarta.servlet.http.HttpServletRequest;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.time.*;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;
import static local.workspace.delivery.GitLabTimeline.*;

@RestController
@RequestMapping("/api/projects/{id}")
@ConditionalOnProperty(name="delivery.jdbc-url")
class RepositorySync {
    record Connection(String repository,boolean connected,String lastSuccess) {}
    record Link(String repository) {}
    record Credential(String token) {}
    record Access(String repository,String token) {}
    private final DeliveryDatabase data;
    private final PrivateProjects projects;
    final GitLab git;
    private final GitLabTimeline timeline;
    private final MemberTokens tokens;
    private final ObjectMapper json;
    RepositorySync(DeliveryDatabase data,PrivateProjects projects,GitLab git,MemberTokens tokens,ObjectMapper json) {
        this.data=data; this.projects=projects; this.git=git; this.tokens=tokens; this.json=json;
        timeline=new GitLabTimeline(git);
    }
    String encode(Object value) {
        try {return json.writeValueAsString(value);} catch(JsonProcessingException e){throw new IllegalStateException(e);}
    }
    <T> T decode(String value,TypeReference<T> type) {
        try {return json.readValue(value,type);} catch(JsonProcessingException e){throw new IllegalStateException(e);}
    }
    @PostMapping(value="/repository",consumes="application/json")
    Map<String,String> link(@PathVariable String id,@RequestBody Link input,HttpServletRequest request) {
        projects.owner(id,Accounts.current(request));
        String repo=input.repository;
        if(repo==null || repo.length()>500 || !repo.matches("[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)+") ||
            Arrays.stream(repo.split("/")).anyMatch(s->s.equals(".") || s.equals(".."))) throw new ResponseStatusException(BAD_REQUEST);
        return data.tx.execute(status->{
            String old=data.db.queryForObject("select repository from delivery_project where id=? for update",String.class,id);
            if(!repo.equals(old)) {
                data.db.update("delete from delivery_connection where project=?",id);
                data.db.update("delete from delivery_hook where project=?",id);
                data.db.update("update delivery_project set repository=?,hook_secret=? where id=?",repo,UUID.randomUUID().toString(),id);
            }
            return Map.of("repository",repo,"hookSecret",data.db.queryForObject("select hook_secret from delivery_project where id=?",String.class,id));
        });
    }
    @GetMapping("/connection") Connection status(@PathVariable String id,HttpServletRequest request) {
        String account=Accounts.current(request); projects.require(id,account);
        return status(id,account);
    }
    private Connection status(String id,String account) {
        return data.db.queryForObject("""
            select p.repository,c.healthy,c.last_success from delivery_project p left join delivery_connection c
            on p.id=c.project and c.account=? where p.id=?
            """,(r,i)->new Connection(r.getString(1),r.getBoolean(2),r.getString(3)),account,id);
    }
    @PostMapping(value="/connection",consumes="application/json")
    Connection connect(@PathVariable String id,@RequestBody Credential input,HttpServletRequest request) {
        String account=Accounts.current(request); projects.require(id,account);
        if(input.token==null || input.token.isBlank() || input.token.length()>2048 || input.token.chars().anyMatch(c->c<33 || c>126))
            throw new ResponseStatusException(BAD_REQUEST);
        String repository=status(id,account).repository;
        if(repository==null) throw new ResponseStatusException(CONFLICT);
        git.get(input.token,GitLab.project(repository));
        String sealed=tokens.seal(id+"/"+account,input.token);
        data.tx.executeWithoutResult(tx->{
            String current=data.db.queryForObject("select repository from delivery_project where id=? for update",String.class,id);
            if(!repository.equals(current)) throw new ResponseStatusException(CONFLICT);
            projects.require(id,account);
            if(data.db.update("update delivery_connection set credential=?,healthy=false where project=? and account=?",sealed,id,account)==0)
                data.db.update("insert into delivery_connection(project,account,credential,healthy) values(?,?,?,false)",id,account,sealed);
        });
        reconcile(id,account);
        return status(id,account);
    }
    Access access(String id,String account) {
        projects.require(id,account);
        return data.db.query("""
            select p.repository,c.credential from delivery_project p join delivery_connection c on c.project=p.id
            where p.id=? and c.account=?
            """,(r,i)->new Access(r.getString(1),tokens.open(id+"/"+account,r.getString(2))),id,account).stream().findFirst().orElse(null);
    }
    @Scheduled(fixedDelayString="${delivery.sync-period-ms:120000}")
    void reconcileAll() {
        var entries=data.db.query("select project, account from delivery_connection",(r,i)->List.of(r.getString(1),r.getString(2)));
        for(var entry:entries) reconcile(entry.get(0),entry.get(1));
    }
    @PostMapping(value="/sync",consumes="application/json") Connection sync(@PathVariable String id,HttpServletRequest request) {
        String account=Accounts.current(request); projects.require(id,account); reconcile(id,account); return status(id,account);
    }
    private void reconcile(String id,String account) {
        // Serialize snapshots with relinking, token replacement and concurrent webhook reconciliation.
        try { data.tx.executeWithoutResult(tx->{
            data.db.queryForObject("select id from delivery_project where id=? for update",String.class,id);
            var access=access(id,account); if(access==null) return;
            History loaded=timeline.load(access.repository,access.token);
            var reviews=new ArrayList<>(loaded.reviews().stream().filter(r->!r.action().startsWith("rules_")).toList());
            var previous=history(id,account).reviews.stream().filter(r->r.action().startsWith("rules_")).toList();
            reviews.addAll(previous);
            for(var observation:loaded.reviews()) if(observation.action().startsWith("rules_")) {
                Review last=null;
                for(var review:previous) if(review.mr()==observation.mr()) last=review;
                if(last==null || !last.sha().equals(observation.sha()) || !last.action().equals(observation.action()) ||
                    !last.actor().equals(observation.actor()) || !last.rules().equals(observation.rules())) reviews.add(observation);
            }
            data.db.update("delete from delivery_history where project=? and account=?",id,account);
            data.db.update("insert into delivery_history values(?,?,?,?)",id,account,encode(loaded.versions()),encode(reviews));
            data.db.update("update delivery_connection set healthy=true,last_success=? where project=? and account=?",Instant.now().toString(),id,account);
        }); } catch(RuntimeException e) {
            data.db.update("update delivery_connection set healthy=false where project=? and account=?",id,account);
        }
    }
    record Stored(List<Version> versions,List<Review> reviews) {}
    Stored history(String id,String account) {
        return data.db.query("select versions,reviews from delivery_history where project=? and account=?",(r,i)->new Stored(
            decode(r.getString(1),new TypeReference<List<Version>>(){}),decode(r.getString(2),new TypeReference<List<Review>>(){})),id,account)
            .stream().findFirst().orElse(new Stored(List.of(),List.of()));
    }
    List<Review> hooks(String id) {
        return data.db.query("select payload from delivery_hook where project=?",(r,i)->decode(r.getString(1),new TypeReference<Review>(){}),id);
    }
    @PostMapping(value="/gitlab-events",consumes="application/json")
    void webhook(@PathVariable String id,@RequestHeader("X-Gitlab-Token") String secret,@RequestBody JsonNode body) {
        data.tx.executeWithoutResult(tx->{
            var rows=data.db.queryForList("select repository,hook_secret from delivery_project where id=? for update",id);
            if(rows.isEmpty() || !(rows.get(0).get("hook_secret") instanceof String expected) ||
                !MessageDigest.isEqual(secret.getBytes(StandardCharsets.UTF_8),expected.getBytes(StandardCharsets.UTF_8)))
                throw new ResponseStatusException(FORBIDDEN);
            if(!body.path("project").path("path_with_namespace").asText().equals(rows.get(0).get("repository"))) throw new ResponseStatusException(BAD_REQUEST);
            if(!"merge_request".equals(body.path("object_kind").asText())) return;
            var attrs=body.path("object_attributes"); String action=attrs.path("action").asText();
            if(!Set.of("approved","unapproved").contains(action)) return;
            String sha=attrs.path("last_commit").path("id").asText();
            int iid=attrs.path("iid").asInt();
            if(iid<=0 || !sha.matches("[0-9a-fA-F]{40,64}")) throw new ResponseStatusException(BAD_REQUEST);
            Instant at;
            try {at=Instant.parse(attrs.path("actioned_at").asText(attrs.path("updated_at").asText()).replace(" UTC","Z").replace(' ','T'));}
            catch(java.time.format.DateTimeParseException e){throw new ResponseStatusException(BAD_REQUEST);}
            var review=new Review(iid,at,sha,action,body.path("user").path("username").asText(),"","");
            String key=UUID.nameUUIDFromBytes(encode(review).getBytes(StandardCharsets.UTF_8)).toString();
            if(data.db.queryForList("select event_key from delivery_hook where project=? and event_key=?",String.class,id,key).isEmpty())
                data.db.update("insert into delivery_hook values(?,?,?)",id,key,encode(review));
        });
    }
}
