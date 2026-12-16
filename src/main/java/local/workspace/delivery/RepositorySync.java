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
    record Authorization(GitLab.Identity gitlab,boolean oauthConfigured,String method) {}
    Authorization authorization(String account) {
        return data.db.query("select user_id,username,method from delivery_gitlab_binding where account=? and instance=?",
            (r,i)->new Authorization(new GitLab.Identity(r.getLong(1),r.getString(2)),settings.enabled(),r.getString(3)),account,git.host)
            .stream().findFirst().orElse(new Authorization(null,settings.enabled(),null));
    }
    record Connection(String repository,Long repositoryId,boolean connected,String lastSuccess,
                      GitLab.Identity gitlab,boolean oauthConfigured,boolean associated,boolean legacyConnection,String method,boolean paused) {}
    record Link(String repository) {}
    record Credential(String token) {
        GitLab.Token personalToken() {
            if(token==null || !token.matches("[!-~]{1,2048}")) throw new ResponseStatusException(BAD_REQUEST);
            return new GitLab.Token(token,false,null,0);
        }
        @Override public String toString() {return "[redacted]";}
    }
    record Access(String repository,GitLab.Token token,String generation,boolean healthy) {}
    private final DeliveryDatabase data;
    private final OAuthSettings settings;
    private final Map<String,Long> legacyIds;
    private final PrivateProjects projects;
    final GitLab git;
    private final GitLabTimeline timeline;
    private final IssueEvidence issues;
    private final MemberTokens tokens;
    private final ObjectMapper json;
    RepositorySync(DeliveryDatabase data,PrivateProjects projects,GitLab git,MemberTokens tokens,ObjectMapper json,IssueEvidence issues,OAuthSettings settings,
            @org.springframework.beans.factory.annotation.Value("${delivery.legacy-repository-ids:}") String legacy) {
        this.json=json;
        legacyIds=legacy.isBlank()?Map.of():decode(legacy,new TypeReference<Map<String,Long>>(){});
        this.settings=settings;
        this.issues=issues;
        this.data=data; this.projects=projects; this.git=git; this.tokens=tokens;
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
            var current=data.db.queryForMap("select repository,repository_id,gitlab_host from delivery_project where id=? for update",id);
            if(!repo.equals(current.get("repository"))) {
                if(current.get("repository")!=null && (current.get("repository_id")!=null || current.get("gitlab_host")==null))
                    throw new ResponseStatusException(CONFLICT);
                data.db.update("update delivery_project set repository=?,hook_secret=?,gitlab_host=? where id=?",repo,UUID.randomUUID().toString(),git.host,id);
            }
            return Map.of("repository",repo,"hookSecret",data.db.queryForObject("select hook_secret from delivery_project where id=?",String.class,id));
        });
    }
    @GetMapping("/connection") Connection status(@PathVariable String id,HttpServletRequest request) {
        String account=Accounts.current(request); projects.require(id,account);
        var state=initialize(id,account);
        if(!state.connected()) return state;
        try {access(id,account);}
        catch(ResponseStatusException e) {
            if(!e.getStatusCode().is5xxServerError()) throw e;
        }
        return status(id,account);
    }
    Connection initialize(String id,String account) {
        var state=status(id,account);
        if(state.connected() || state.paused() || state.gitlab()==null || !state.associated() || state.legacyConnection()) return state;
        reconcile(id,account);
        return status(id,account);
    }
    Connection status(String id,String account) {
        return data.db.queryForObject("""
            select p.repository,c.healthy,c.last_success,p.repository_id,b.user_id,b.username,p.creator,c.oauth,b.method,c.paused
            from delivery_project p left join delivery_connection c on p.id=c.project and c.account=?
            left join delivery_gitlab_binding b on b.account=? and b.instance=? where p.id=?
            """,(r,i)->{
                boolean visible=r.getBoolean(2) || account.equals(r.getString(7));
                var identity=r.getObject(5)==null?null:new GitLab.Identity(r.getLong(5),r.getString(6));
                return new Connection(visible?r.getString(1):null,visible?r.getObject(4,Long.class):null,
                    r.getBoolean(2),r.getString(3),identity,settings.enabled(),r.getString(1)!=null,
                    Boolean.FALSE.equals(r.getObject(8)),r.getString(9),r.getBoolean(10));
            },account,account,git.host,id);
    }
    @PostMapping(value="/connection",consumes="application/json")
    Connection connect(@PathVariable String id,@RequestBody Credential input,HttpServletRequest request) {
        String account=Accounts.current(request); projects.require(id,account);
        var token=input.personalToken();
        if(status(id,account).gitlab()!=null) throw new ResponseStatusException(CONFLICT);
        // Legacy clients only granted access to this project. Verify new requests without widening their scope.
        var identity=git.identify(token);
        if(!data.db.queryForList("select account from delivery_gitlab_binding where instance=? and user_id=?",
                String.class,git.host,identity.id()).isEmpty()) throw new ResponseStatusException(CONFLICT);
        String repository=data.db.queryForObject("select repository from delivery_project where id=?",String.class,id);
        if(repository==null) throw new ResponseStatusException(CONFLICT);
        verify(id,repository,input.token,false);
        String sealed=tokens.seal(id+"/"+account,input.token);
        data.tx.executeWithoutResult(tx->{
            String current=data.db.queryForObject("select repository from delivery_project where id=? for update",String.class,id);
            if(!repository.equals(current)) throw new ResponseStatusException(CONFLICT);
            projects.require(id,account);
            data.db.queryForObject("select account from delivery_account where account=? for update",String.class,account);
            if(status(id,account).gitlab()!=null) throw new ResponseStatusException(CONFLICT);
            storeConnection(id,account,sealed,false);
        });
        reconcile(id,account);
        return status(id,account);
    }
    // The original oauth flag distinguishes a reference to the personal binding from a legacy project secret.
    void activatePersonal(String project,String account) {
        data.db.update("update delivery_connection set generation=?,healthy=false where account=? and oauth=true",
            UUID.randomUUID().toString(),account);
        if(project!=null && status(project,account).associated()) storeConnection(project,account,"",true);
    }
    void storeConnection(String id,String account,String sealed,boolean personal) {
        String generation=UUID.randomUUID().toString();
        if(data.db.update("update delivery_connection set credential=?,generation=?,oauth=?,healthy=false,paused=false where project=? and account=?",
                sealed,generation,personal,id,account)==0)
            data.db.update("insert into delivery_connection(project,account,credential,generation,oauth,healthy) values(?,?,?,?,?,false)",
                id,account,sealed,generation,personal);
    }
    private void ensurePersonalConnection(String id,String account) {
        data.db.update("""
            insert into delivery_connection(project,account,credential,generation,oauth,healthy)
            select project,account,'',?,true,false from delivery_member
            where project=? and account=? and accepted=true on conflict do nothing
            """,UUID.randomUUID().toString(),id,account);
    }
    @DeleteMapping("/connection")
    Connection disconnect(@PathVariable String id,HttpServletRequest request) {
        String account=Accounts.current(request); projects.require(id,account);
        data.tx.executeWithoutResult(tx->{
            ensurePersonalConnection(id,account);
            data.db.update("""
                update delivery_connection set credential='',oauth=true,paused=true,healthy=false,generation=?
                where project=? and account=?
                """,UUID.randomUUID().toString(),id,account);
        });
        return status(id,account);
    }
    void unavailable(String id,String account,Access access) {
        unavailable(id,account,access.generation);
    }
    private void unavailable(String id,String account,String generation) {
        data.db.update("update delivery_connection set healthy=false where project=? and account=? and generation=?",id,account,generation);
    }
    void verifyReplacement(String project,String account,GitLab.Token token) {
        var previous=data.db.queryForList("""
            select p.repository from delivery_project p join delivery_connection c on c.project=p.id
            where p.id=? and c.account=? and c.oauth=false
            """,String.class,project,account);
        if(!previous.isEmpty()) verify(project,previous.get(0),token.value(),token.oauth());
    }
    private GitLab.Token verify(String id,String repository,String value,boolean oauth) {
        var row=data.db.queryForMap("select gitlab_host,repository_id from delivery_project where id=?",id);
        var host=row.get("gitlab_host");
        if(host!=null && !git.host.equals(host)) throw new ResponseStatusException(CONFLICT);
        var remote=git.get(new GitLab.Token(value,oauth,null,0),GitLab.project(repository));
        long number=remote.path("id").asLong();
        if(number<=0 || !repository.equals(remote.path("path_with_namespace").asText()))
            throw new ResponseStatusException(CONFLICT);
        var token=new GitLab.Token(value,oauth,repository,number);
        if(row.get("repository_id")==null) {
            if(host==null) verifyLegacy(id,token);
            data.db.update("""
                update delivery_project set gitlab_host=?,repository_id=?
                where id=? and repository=? and repository_id is null
                """,git.host,number,id,repository);
        }
        if(data.db.queryForObject("select count(*) from delivery_project where id=? and gitlab_host=? and repository_id=?",
                Integer.class,id,git.host,number)!=1) throw new ResponseStatusException(CONFLICT);
        return token;
    }
    // Old installations stored no project ID. Check archived GitLab objects before first pin.
    private void verifyLegacy(String id,GitLab.Token token) {
        String path=token.repository();
        if(legacyIds.containsKey(id)) {
            if(!Objects.equals(legacyIds.get(id),token.id())) throw new ResponseStatusException(CONFLICT);
            return;
        }
        var tickets=data.db.queryForList("select distinct iid,object_id from delivery_issue_version where project=? and repository=?",id,path);
        for(var ticket:tickets) {
            var issue=git.optional(token,GitLab.project(path)+"/issues/"+ticket.get("iid"));
            if(issue.isNull()) continue;
            if(!issue.path("id").asText().equals(ticket.get("object_id"))) throw new ResponseStatusException(CONFLICT);
            return;
        }
        if(!tickets.isEmpty()) throw new ResponseStatusException(CONFLICT);
        // A mirror can share every SHA and blob. GitLab note IDs, like issue IDs, belong to the instance.
        for(String payload:data.db.queryForList("select reviews from delivery_history where project=?",String.class,id)) {
            for(var review:decode(payload,new TypeReference<List<Review>>(){})) {
                if(review.note().isEmpty()) continue;
                var note=git.optional(token,GitLab.mr(path,review.mr())+"/notes/"+review.note());
                if(note.isNull()) continue;
                if(!review.note().equals(note.path("id").asText()) ||
                    !review.at().equals(Instant.parse(note.required("created_at").asText())))
                    throw new ResponseStatusException(CONFLICT);
                return;
            }
        }
        throw new ResponseStatusException(CONFLICT,"旧关联缺少可核实的 GitLab 标识");
    }
    // A new membership or association may appear after the member granted access.
    private static final String ELIGIBLE="""
        from delivery_member m join delivery_project p on p.id=m.project
        left join delivery_connection c on c.project=m.project and c.account=m.account
        left join delivery_gitlab_binding b on b.account=m.account and b.instance=?
        where m.accepted=true and p.repository is not null and (c.paused=false or (c.project is null and b.account is not null))
        """;
    Access access(String id,String account) {
        return access(id,account,true);
    }
    private Access access(String id,String account,boolean initialize) {
        projects.require(id,account);
        var rows=data.db.queryForList("""
            select p.repository,c.credential,c.generation,c.oauth as personal,b.credential as binding,b.expires_at,c.healthy,b.method
            """+ELIGIBLE+" and p.id=? and m.account=?",git.host,id,account);
        if(rows.isEmpty()) return null;
        var row=rows.get(0);
        String repository=(String)row.get("repository"),generation=(String)row.get("generation");
        if(generation==null) {
            ensurePersonalConnection(id,account);
            return access(id,account,initialize);
        }
        boolean personal=(boolean)row.get("personal");
        if(initialize && personal && !(boolean)row.get("healthy")) {
            if(!reconcile(id,account) && !status(id,account).connected()) return null;
            return access(id,account,false);
        }
        try {
            if(personal && (row.get("binding")==null || row.get("expires_at") instanceof Long expiry && expiry<=Instant.now().getEpochSecond()))
                throw new ResponseStatusException(FORBIDDEN);
            String scope=personal?settings.scope(account):id+"/"+account;
            boolean bearer=personal && "OAUTH".equals(row.get("method"));
            var token=verify(id,repository,tokens.open(scope,(String)row.get(personal?"binding":"credential")),bearer);
            return new Access(repository,token,generation,(boolean)row.get("healthy"));
        } catch(ResponseStatusException e) {
            if(personal && e instanceof GitLab.InvalidCredential) {
                // A late 401 must never invalidate a newer grant. A repository 403 only affects that project.
                data.db.update("""
                    update delivery_gitlab_binding set expires_at=0 where account=? and instance=? and credential=?
                    """,account,git.host,row.get("binding"));
            }
            unavailable(id,account,generation);
            if(e.getStatusCode().is5xxServerError()) throw e;
            return null;
        }
    }
    @Scheduled(fixedDelayString="${delivery.sync-period-ms:120000}")
    void reconcileAll() {
        var entries=data.db.query("select m.project,m.account "+ELIGIBLE,(r,i)->List.of(r.getString(1),r.getString(2)),git.host);
        for(var entry:entries) reconcile(entry.get(0),entry.get(1));
    }
    @PostMapping(value="/sync",consumes="application/json") Connection sync(@PathVariable String id,HttpServletRequest request) {
        String account=Accounts.current(request); projects.require(id,account); reconcile(id,account); return status(id,account);
    }
    boolean reconcile(String id,String account) {
        return reconcile(id,account,null,false);
    }
    boolean reconcileForCompletion(String id,String account) {
        return reconcile(id,account,null,true);
    }
    private boolean reconcile(String id,String account,Integer requestedMr,boolean propagateToolErrors) {
        Access access;
        try {access=access(id,account,false);}
        catch(ResponseStatusException e) {
            if(propagateToolErrors) throw e;
            return false;
        }
        if(access==null) return false;
        try {
            // Network reads run outside the transaction. A newer sync or a relink invalidates this snapshot.
            Integer changedMr=access.healthy?requestedMr:null;
            var tickets=changedMr==null && !propagateToolErrors?issues.load(access):List.<IssueEvidence.Version>of();
            History loaded=timeline.load(access.repository,access.token,changedMr);
            return Boolean.TRUE.equals(data.tx.execute(tx->{
                if(data.db.update("""
                    update delivery_connection set generation=?,healthy=true,last_success=?
                    where project=? and account=? and generation=? and exists
                    (select 1 from delivery_project where id=? and repository=?)
                    """,UUID.randomUUID().toString(),Instant.now().toString(),id,account,access.generation,id,access.repository)==0) return false;
                tickets.forEach(v->issues.archive(id,account,access,v));
                var prior=history(id,account);
                var versions=new ArrayList<>(loaded.versions());
                var reviews=new ArrayList<>(prior.reviews.stream().filter(r->r.action().startsWith("rules_") ||
                    (changedMr!=null && r.mr()!=changedMr)).toList());
                if(changedMr!=null) prior.versions.stream().filter(v->v.mr()!=changedMr).forEach(versions::add);
                for(var review:loaded.reviews()) {
                    if(review.action().startsWith("rules_") && sameObservation(prior.reviews,review)) continue;
                    reviews.add(review);
                }
                data.db.update("delete from delivery_history where project=? and account=?",id,account);
                data.db.update("insert into delivery_history values(?,?,?,?)",id,account,encode(versions),encode(reviews));
                return true;
            }));
        } catch(RuntimeException e) {
            unavailable(id,account,access.generation);
            if(propagateToolErrors && e instanceof ResponseStatusException failure && failure.getStatusCode().is5xxServerError()) throw failure;
            return false;
        }
    }
    private boolean sameObservation(List<Review> previous,Review observation) {
        return previous.stream().filter(r->r.mr()==observation.mr() && r.action().startsWith("rules_"))
            .max(Comparator.comparing(Review::at)).filter(last->last.sha().equals(observation.sha()) &&
                last.action().equals(observation.action()) && last.actor().equals(observation.actor()) &&
                last.rules().equals(observation.rules())).isPresent();
    }
    record Dirty(String project,int mr,String revision) {}
    @Scheduled(fixedDelayString="${delivery.incremental-period-ms:5000}")
    void reconcileChanges() {
        var changes=data.db.query("select project,mr,revision from delivery_dirty_mr",
            (r,i)->new Dirty(r.getString(1),r.getInt(2),r.getString(3)));
        for(var change:changes) {
            var accounts=data.db.queryForList("select m.account "+ELIGIBLE+" and m.project=?",String.class,git.host,change.project);
            boolean success=true;
            for(String account:accounts) success &= reconcile(change.project,account,change.mr,false);
            if(success) data.db.update("delete from delivery_dirty_mr where project=? and mr=? and revision=?",
                change.project,change.mr,change.revision);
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
            var rows=data.db.queryForList("select repository,hook_secret,repository_id,gitlab_host from delivery_project where id=? for update",id);
            if(rows.isEmpty() || !(rows.get(0).get("hook_secret") instanceof String expected) ||
                !MessageDigest.isEqual(secret.getBytes(StandardCharsets.UTF_8),expected.getBytes(StandardCharsets.UTF_8)))
                throw new ResponseStatusException(FORBIDDEN);
            if(!git.host.equals(rows.get(0).get("gitlab_host")) ||
                !Objects.equals(body.path("project").path("id").asLong(),rows.get(0).get("repository_id")) ||
                !body.path("project").path("path_with_namespace").asText().equals(rows.get(0).get("repository"))) throw new ResponseStatusException(BAD_REQUEST);
            if(!"merge_request".equals(body.path("object_kind").asText())) return;
            var attrs=body.path("object_attributes"); String action=attrs.path("action").asText();
            int iid=attrs.path("iid").asInt();
            if(iid<=0) throw new ResponseStatusException(BAD_REQUEST);
            String revision=UUID.randomUUID().toString();
            if(data.db.update("update delivery_dirty_mr set revision=? where project=? and mr=?",revision,id,iid)==0)
                data.db.update("insert into delivery_dirty_mr values(?,?,?)",id,iid,revision);
            if(!Set.of("approved","unapproved").contains(action)) return;
            String sha=attrs.path("last_commit").path("id").asText();
            if(!sha.matches("[0-9a-fA-F]{40,64}")) throw new ResponseStatusException(BAD_REQUEST);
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
