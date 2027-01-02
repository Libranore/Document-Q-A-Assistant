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
    record Authorization(GitLab.Identity gitlab,boolean oauthConfigured,String method,boolean expired) {}
    Authorization authorization(String account) {
        return data.db.query("select user_id,username,method,expires_at=0 from delivery_gitlab_binding where account=? and instance=?",
            (r,i)->new Authorization(new GitLab.Identity(r.getLong(1),r.getString(2)),settings.enabled(),r.getString(3),r.getBoolean(4)),account,git.host)
            .stream().findFirst().orElse(new Authorization(null,settings.enabled(),null,false));
    }
    record Connection(String repository,Long repositoryId,boolean connected,String lastSuccess,
                      GitLab.Identity gitlab,boolean oauthConfigured,boolean associated,boolean legacyConnection,String method,boolean paused,boolean expired) {}
    record Credential(String token) {
        GitLab.Token personalToken() {
            if(token==null || !token.matches("[!-~]{1,2048}")) throw new ResponseStatusException(BAD_REQUEST);
            return new GitLab.Token(token,false,null,0);
        }
        @Override public String toString() {return "[redacted]";}
    }
    record Access(String repository,GitLab.Token token,String generation,boolean healthy,String lastSuccess,boolean primary,Long referenceId) {
        long id() {return token.id();}
    }
    private final DeliveryDatabase data;
    private final OAuthSettings settings;
    private final Map<String,Long> legacyIds;
    private final PrivateProjects projects;
    final GitLab git;
    final PersonalAuthorization personal;
    private final GitLabTimeline timeline;
    private final IssueEvidence issues;
    private final GitLabTodos todos;
    private final MemberTokens tokens;
    private final ObjectMapper json;
    private final org.springframework.context.ApplicationEventPublisher events;
    RepositorySync(DeliveryDatabase data,PrivateProjects projects,GitLab git,MemberTokens tokens,ObjectMapper json,IssueEvidence issues,GitLabTodos todos,OAuthSettings settings,PersonalAuthorization personal,
            org.springframework.context.ApplicationEventPublisher events,
            @org.springframework.beans.factory.annotation.Value("${delivery.legacy-repository-ids:}") String legacy) {
        this.json=json;
        this.events=events;
        legacyIds=legacy.isBlank()?Map.of():decode(legacy,new TypeReference<Map<String,Long>>(){});
        this.settings=settings; this.personal=personal;
        this.issues=issues;
        this.todos=todos;
        this.data=data; this.projects=projects; this.git=git; this.tokens=tokens;
        timeline=new GitLabTimeline(git);
    }
    @jakarta.annotation.PostConstruct
    void backfillMaterials() {
        // Upgrade only missing projections, under the same row lock as a concurrent sync.
        data.tx.executeWithoutResult(tx->data.db.query("""
            select project,account,repository_id,versions,reviews from delivery_repository_sync s
            where instance=? and versions<>'[]' and not exists (
                select 1 from delivery_material m where m.project=s.project and m.account=s.account
                and m.instance=s.instance and m.repository_id=s.repository_id)
            order by project,account,repository_id for update
            """,r->{
                indexMaterials(r.getString(1),r.getString(2),r.getLong(3),
                    decode(r.getString(4),new TypeReference<List<Version>>(){}),
                    decode(r.getString(5),new TypeReference<List<Review>>(){}));
            },git.host));
    }

    String encode(Object value) {
        try {return json.writeValueAsString(value);} catch(JsonProcessingException e){throw new IllegalStateException(e);}
    }
    <T> T decode(String value,TypeReference<T> type) {
        try {return json.readValue(value,type);} catch(JsonProcessingException e){throw new IllegalStateException(e);}
    }
    @GetMapping("/connection") Connection status(@PathVariable String id,HttpServletRequest request) {
        String account=Accounts.current(request); projects.require(id,account);
        var state=initialize(id,account);
        if(state.gitlab()!=null && !state.expired() && (state.paused() || state.legacyConnection() || !state.associated())) {
            personal.check(account);
            state=status(id,account);
        }
        if(!state.connected()) return state;
        try {access(id,account);}
        catch(ResponseStatusException e) {
            if(!e.getStatusCode().is5xxServerError()) throw e;
        }
        return status(id,account);
    }
    Connection initialize(String id,String account) {
        var state=status(id,account);
        if(state.connected() || state.paused() || state.gitlab()==null || state.expired() || !state.associated() || state.legacyConnection()) return state;
        reconcile(id,account);
        return status(id,account);
    }
    Connection status(String id,String account) {
        return data.db.queryForObject("""
            select p.repository,c.healthy,c.last_success,p.repository_id,b.user_id,b.username,p.creator,c.oauth,b.method,c.paused,b.expires_at=0,p.gitlab_host,
                (p.repository_id is null and p.repository is not null or exists(
                    select 1 from delivery_repository r where r.project=p.id and r.instance=p.gitlab_host and r.attached=true))
            from delivery_project p left join delivery_connection c on p.id=c.project and c.account=?
            left join delivery_gitlab_binding b on b.account=? and b.instance=? where p.id=?
            """,(r,i)->{
                boolean sameInstance=r.getString(12)==null || git.host.equals(r.getString(12));
                boolean visible=sameInstance && r.getBoolean(2) && (!r.getBoolean(8) || r.getObject(5)!=null && !r.getBoolean(11));
                var identity=r.getObject(5)==null?null:new GitLab.Identity(r.getLong(5),r.getString(6));
                return new Connection(visible?r.getString(1):null,visible?r.getObject(4,Long.class):null,
                    visible,sameInstance?r.getString(3):null,identity,settings.enabled(),r.getBoolean(13),
                    Boolean.FALSE.equals(r.getObject(8)),r.getString(9),r.getBoolean(10),r.getBoolean(11));
            },account,account,git.host,id);
    }
    @PostMapping(value="/connection",consumes="application/json")
    Connection connect(@PathVariable String id,@RequestBody Credential input,HttpServletRequest request) {
        String account=Accounts.current(request); projects.require(id,account);
        var token=input.personalToken();
        if(status(id,account).gitlab()!=null) throw new ResponseStatusException(CONFLICT);
        // Legacy clients only granted access to this project. Verify new requests without widening their scope.
        var identity=git.identify(token);
        String repository=data.db.queryForList("""
            select repository from delivery_project where id=? and (creator=? or gitlab_host is null or repository_id is not null)
            """,String.class,id,account).stream().filter(Objects::nonNull).findFirst().orElse(null);
        if(repository==null) throw new ResponseStatusException(CONFLICT);
        String sealed=tokens.seal(id+"/"+account,input.token);
        data.tx.executeWithoutResult(tx->{
            String current=data.db.queryForObject("select repository from delivery_project where id=? for update",String.class,id);
            if(!repository.equals(current)) throw new ResponseStatusException(CONFLICT);
            projects.require(id,account);
            data.db.queryForObject("select account from delivery_account where account=? for update",String.class,account);
            if(status(id,account).gitlab()!=null) throw new ResponseStatusException(CONFLICT);
            personal.requireAvailable(account,identity.id());
            verify(id,repository,token);
            storeConnection(id,account,sealed,false);
            data.db.update("update delivery_connection set legacy_user_id=? where project=? and account=?",identity.id(),id,account);
        });
        reconcile(id,account);
        return status(id,account);
    }
    // The original oauth flag distinguishes a reference to the personal binding from a legacy project secret.
    void invalidatePersonalConnections(String account) {
        data.db.update("""
            update delivery_repository_sync set generation=?,healthy=false,sync_failed=false where account=? and
            (repository_id<>(select repository_id from delivery_project where id=delivery_repository_sync.project)
            or project in (select project from delivery_connection where account=? and oauth=true))
            """,UUID.randomUUID().toString(),account,account);
        data.db.update("update delivery_connection set generation=?,healthy=false where account=? and oauth=true",
            UUID.randomUUID().toString(),account);
    }
    void activatePersonal(String project,String account) {
        invalidatePersonalConnections(account);
        if(project!=null && status(project,account).associated()) storeConnection(project,account,"",true);
    }
    void storeConnection(String id,String account,String sealed,boolean personal) {
        resetSources(id,account);
        String generation=UUID.randomUUID().toString();
        if(data.db.update("update delivery_connection set credential=?,generation=?,oauth=?,healthy=false,paused=false,legacy_user_id=null where project=? and account=?",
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
            resetSources(id,account);
            data.db.update("""
                update delivery_connection set credential='',oauth=true,paused=true,healthy=false,generation=?,legacy_user_id=null
                where project=? and account=?
                """,UUID.randomUUID().toString(),id,account);
        });
        return status(id,account);
    }
    private void resetSources(String id,String account) {
        data.db.update("update delivery_repository_sync set healthy=false,sync_failed=false,generation=? where project=? and account=?",
            UUID.randomUUID().toString(),id,account);
    }
    void unavailable(String id,String account,Access access) {
        unavailable(id,account,access.id(),access.generation,access.primary);
    }
    // A denied source retires the observed generation. A late sync cannot restore it.
    void unavailable(String id,String account,long repository,String generation,boolean primary) {
        markUnavailable(id,account,repository,generation,primary,false);
    }
    private void markUnavailable(String id,String account,long repository,String generation,boolean primary,boolean failed) {
        data.tx.executeWithoutResult(tx->{
            if(data.db.update("""
                update delivery_repository_sync set healthy=false,sync_failed=(sync_failed or ?),generation=?
                where project=? and account=? and instance=? and repository_id=? and generation=?
                """,failed,failed?generation:UUID.randomUUID().toString(),id,account,git.host,repository,generation)==1 && primary)
                data.db.update("update delivery_connection set healthy=false where project=? and account=?",id,account);
        });
    }
    void verifyReplacement(String project,String account,GitLab.Token token) {
        var previous=data.db.queryForList("""
            select p.repository from delivery_project p join delivery_connection c on c.project=p.id
            where p.id=? and c.account=? and c.oauth=false
            """,String.class,project,account);
        if(!previous.isEmpty()) verify(project,previous.get(0),token);
    }
    private GitLab.Token verify(String id,String repository,GitLab.Token credential) {
        var row=data.db.queryForMap("select gitlab_host,repository_id from delivery_project where id=?",id);
        var host=row.get("gitlab_host");
        if(host!=null && !git.host.equals(host)) throw new ResponseStatusException(CONFLICT);
        var remote=git.get(credential,GitLab.project(repository));
        if(row.get("repository_id") instanceof Long pinned && pinned!=remote.path("id").asLong())
            throw new ResponseStatusException(CONFLICT);
        var readable=git.readable(credential,remote);
        if(readable==null) throw new ResponseStatusException(FORBIDDEN);
        long number=readable.id();
        if(!repository.equals(readable.path())) throw new ResponseStatusException(CONFLICT);
        var token=credential.pin(repository,number);
        if(row.get("repository_id")==null) {
            if(host==null) verifyLegacy(id,token);
            data.db.update("""
                update delivery_project set gitlab_host=?,repository_id=?
                where id=? and repository=? and repository_id is null
                """,git.host,number,id,repository);
        }
        if(data.db.queryForObject("select count(*) from delivery_project where id=? and gitlab_host=? and repository_id=?",
                Integer.class,id,git.host,number)!=1) throw new ResponseStatusException(CONFLICT);
        if(row.get("repository_id")==null) ProjectRepositories.saveAssociation(data,id,git.host,number,repository,host==null);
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
        where m.accepted=true and p.repository is not null and (c.paused=false or c.project is null)
        and (p.creator=m.account or p.gitlab_host is null or p.repository_id is not null)
        and (c.oauth=false or (b.account is not null and (b.expires_at is null or b.expires_at<>0)))
        """;
    List<Long> repositories(String id) {
        return data.db.queryForList("select repository_id from delivery_repository where project=? and instance=? and attached=true order by repository_id",
            Long.class,id,git.host);
    }
    List<Long> associated(String id,String account) {
        var ids=repositories(id);
        if(ids.isEmpty() && status(id,account).associated()) {
            // Legacy installations may have a path and a project credential but no ID yet.
            try {access(id,account);}
            catch(ResponseStatusException e) {if(!e.getStatusCode().is5xxServerError()) throw e;}
            ids=repositories(id);
        }
        return ids;
    }
    Access access(String id,String account) {return access(id,account,null);}
    Access access(String id,String account,Long number) {
        var source=verified(id,account,number);
        if(source==null || source.healthy) return source;
        refresh(id,account,source,null,false);
        return verified(id,account,source.id());
    }
    // A null number selects the original association, including an unpinned legacy project.
    Access verified(String id,String account,Long number) {
        projects.require(id,account);
        var rows=data.db.queryForList("""
            select p.repository,p.repository_id,c.credential,c.generation,c.oauth as personal
            """+ELIGIBLE+" and p.id=? and m.account=? and (p.gitlab_host is null or p.gitlab_host=?)",git.host,id,account,git.host);
        if(rows.isEmpty()) return null;
        var row=rows.get(0);
        if(row.get("generation")==null) {
            ensurePersonalConnection(id,account);
            return verified(id,account,number);
        }
        boolean primary=number==null || number.equals(row.get("repository_id"));
        boolean usePersonal=!primary || (boolean)row.get("personal");
        String path=(String)row.get("repository");
        if(number==null) number=(Long)row.get("repository_id");
        if(number!=null) {
            var paths=data.db.queryForList("select path from delivery_repository where project=? and instance=? and repository_id=? and attached=true",
                String.class,id,git.host,number);
            if(paths.isEmpty()) return null;
            path=paths.get(0);
        }
        var credential=usePersonal?personal.current(account):
            new GitLab.Token(tokens.open(id+"/"+account,(String)row.get("credential")),false,null,0);
        if(credential==null) return null;
        if(number==null) {
            try {number=verify(id,path,credential).id();}
            catch(ResponseStatusException e) {
                if(e.getStatusCode().is5xxServerError()) throw e;
                return null;
            }
        }
        var token=credential.pin(path,number);
        var source=state(id,account,token,primary);
        if(source==null) {
            if(primary) data.db.update("""
                insert into delivery_repository_sync(project,account,instance,repository_id,generation,versions,reviews,last_success)
                select h.project,h.account,?,?,?,h.versions,h.reviews,c.last_success
                from delivery_history h join delivery_connection c on h.project=c.project and h.account=c.account
                where c.project=? and c.account=? and c.generation=? on conflict do nothing
                """,git.host,number,UUID.randomUUID().toString(),id,account,row.get("generation"));
            data.db.update("""
                insert into delivery_repository_sync(project,account,instance,repository_id,generation)
                select project,account,?,?,? from delivery_connection where project=? and account=? and generation=? on conflict do nothing
                """,git.host,number,UUID.randomUUID().toString(),id,account,row.get("generation"));
            source=state(id,account,token,primary);
            if(source==null) return null;
        }
        if(!Objects.equals(row.get("generation"),data.db.queryForList(
                "select generation from delivery_connection where project=? and account=? and paused=false",
                String.class,id,account).stream().findFirst().orElse(null))) return null;
        try {
            var repo=git.readable(credential,git.optional(credential,GitLab.project(number.toString())));
            if(repo!=null && repo.id()==number && repo.path().equals(path)) return state(id,account,token,primary);
        } catch(ResponseStatusException e) {
            unavailable(id,account,source);
            if(e.getStatusCode().is5xxServerError()) throw e;
            return null;
        }
        unavailable(id,account,source);
        return null;
    }
    private Access state(String id,String account,GitLab.Token token,boolean primary) {
        return data.db.query("""
            select s.generation,s.healthy,s.last_success,r.legacy_references from delivery_repository_sync s
            join delivery_repository r on r.project=s.project and r.instance=s.instance and r.repository_id=s.repository_id
            where s.project=? and s.account=? and s.instance=? and s.repository_id=? and r.attached=true
            """,(r,i)->new Access(token.repository(),token,r.getString(1),r.getBoolean(2),r.getString(3),primary,r.getBoolean(4)?null:token.id()),
            id,account,git.host,token.id()).stream().findFirst().orElse(null);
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
        boolean success=reconcile(id,account,(Long)null,null,false);
        Long original=data.db.queryForObject("select repository_id from delivery_project where id=?",Long.class,id);
        for(long number:repositories(id)) if(!Objects.equals(original,number)) reconcile(id,account,number,null,false);
        return success;
    }
    boolean reconcileForCompletion(String id,String account,Long number) {
        return reconcile(id,account,number,null,true);
    }
    private boolean reconcile(String id,String account,Long number,Integer requestedMr,boolean propagateToolErrors) {
        Access access;
        try {access=verified(id,account,number);}
        catch(ResponseStatusException e) {
            if(propagateToolErrors) throw e;
            return false;
        }
        return access!=null && refresh(id,account,access,requestedMr,propagateToolErrors);
    }
    private boolean refresh(String id,String account,Access access,Integer requestedMr,boolean propagateToolErrors) {
        return refresh(id,account,access,requestedMr,propagateToolErrors,null);
    }

    interface BatchCommit {
        boolean current();
        void complete(String at);
    }
    boolean synchronize(String project,String account,long number,BatchCommit batch) {
        if(!batch.current()) return false;
        var access=verified(project,account,number);
        return access!=null && batch.current() && refresh(project,account,access,null,false,batch);
    }

    private boolean refresh(String id,String account,Access access,Integer requestedMr,boolean propagateToolErrors,BatchCommit batch) {
        try {
            // Network reads run outside the transaction. A newer sync or a relink invalidates this snapshot.
            Integer changedMr=access.healthy?requestedMr:null;
            var details=new ArrayList<JsonNode>();
            var tickets=changedMr==null && !propagateToolErrors?issues.load(access,details):List.<IssueEvidence.Version>of();
            History loaded=timeline.load(access.repository,access.token,changedMr);
            var pending=propagateToolErrors?null:todos.pending(access,loaded.heads());
            if(batch!=null && (!batch.current() || verified(id,account,access.id())==null)) return false;
            return Boolean.TRUE.equals(data.tx.execute(tx->{
                String now=Instant.now().toString();
                if(data.db.update("""
                    update delivery_repository_sync set generation=?,healthy=true,sync_failed=false,last_success=?
                    where project=? and account=? and instance=? and repository_id=? and generation=?
                    """,UUID.randomUUID().toString(),now,id,account,git.host,access.id(),access.generation)==0) return false;
                if(access.primary) data.db.update("update delivery_connection set healthy=true,last_success=? where project=? and account=?",now,id,account);
                tickets.forEach(v->issues.archive(id,account,access,v));
                if(!propagateToolErrors)
                    todos.record(id,account,access,changedMr==null?details:null,loaded.heads(),pending,changedMr);
                var prior=history(id,account,access);
                var versions=new ArrayList<>(loaded.versions());
                var reviews=new ArrayList<>(prior.reviews.stream().filter(r->r.action().startsWith("rules_") ||
                    (changedMr!=null && r.mr()!=changedMr)).toList());
                if(changedMr!=null) prior.versions.stream().filter(v->v.mr()!=changedMr).forEach(versions::add);
                for(var review:loaded.reviews()) {
                    if(review.action().startsWith("rules_") && sameObservation(prior.reviews,review)) continue;
                    reviews.add(review);
                }
                data.db.update("""
                    update delivery_repository_sync set versions=?,reviews=? where project=? and account=? and instance=? and repository_id=?
                    """,encode(versions),encode(reviews),id,account,git.host,access.id());
                indexMaterials(id,account,access.id(),versions,reviews);
                // Commit the sync snapshot and its item together. A stale execution rolls both back.
                if(batch!=null) batch.complete(now);
                return true;
            }));
        } catch(RuntimeException e) {
            if(batch==null || batch.current()) markUnavailable(id,account,access.id(),access.generation,access.primary,true);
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
    record Dirty(String project,long repository,int mr,String revision) {}
    @Scheduled(fixedDelayString="${delivery.incremental-period-ms:5000}")
    void reconcileChanges() {
        reconcileIssues();
        var changes=data.db.query("select project,repository_id,mr,revision from delivery_repository_change where instance=?",
            (r,i)->new Dirty(r.getString(1),r.getLong(2),r.getInt(3),r.getString(4)),git.host);
        for(var change:changes) {
            var accounts=data.db.queryForList("select m.account "+ELIGIBLE+" and m.project=?",String.class,git.host,change.project);
            // A member without access must not cause repeated updates for everyone else.
            // Failed sources recover through a full reconciliation, including missed events.
            for(String account:accounts) reconcile(change.project,account,change.repository,change.mr,false);
            events.publishEvent(change);
            data.db.update("delete from delivery_repository_change where project=? and instance=? and repository_id=? and mr=? and revision=?",
                change.project,git.host,change.repository,change.mr,change.revision);
        }
    }
    // A webhook is only an invalidation. Read the current issue under each member's own grant.
    private void reconcileIssues() {
        record Change(String project,long repository,int iid,String revision) {}
        var changes=data.db.query("select project,repository_id,iid,revision from workbench_issue_change where instance=?",
            (r,i)->new Change(r.getString(1),r.getLong(2),r.getInt(3),r.getString(4)),git.host);
        for(var change:changes) {
            var accounts=data.db.queryForList("select m.account "+ELIGIBLE+" and m.project=?",String.class,git.host,change.project);
            for(var account:accounts) {
                try {
                    var access=verified(change.project,account,change.repository);
                    if(access==null || !access.healthy()) continue;
                    var issue=git.optional(access.token(),GitLab.project(access.repository())+"/issues/"+change.iid);
                    data.tx.executeWithoutResult(tx->{
                        if(data.db.update("""
                            update delivery_repository_sync set generation=? where project=? and account=? and instance=?
                              and repository_id=? and generation=? and healthy
                            """,UUID.randomUUID().toString(),change.project,account,git.host,change.repository,access.generation())==1)
                            todos.issue(change.project,account,access,change.iid,issue);
                    });
                } catch(ResponseStatusException unavailable) {
                    // Periodic reconciliation recovers a missed read without reprocessing healthy members.
                }
            }
            data.db.update("delete from workbench_issue_change where project=? and instance=? and repository_id=? and iid=? and revision=?",
                change.project,git.host,change.repository,change.iid,change.revision);
        }
    }

    // Rebuild alongside the sync snapshot. Strict reads never load another MR's history.
    private void indexMaterials(String project,String account,long repository,List<Version> versions,List<Review> reviews) {
        data.db.update("delete from delivery_material where project=? and account=? and instance=? and repository_id=?",
            project,account,git.host,repository);
        record Key(int mr,String sha) {}
        var files=new LinkedHashMap<Key,List<Version>>();
        var approvals=new HashMap<Key,List<Review>>();
        for(var v:versions) files.computeIfAbsent(new Key(v.mr(),v.sha()),k->new ArrayList<>()).add(v);
        for(var r:reviews) approvals.computeIfAbsent(new Key(r.mr(),r.sha()),k->new ArrayList<>()).add(r);
        data.db.batchUpdate("""
            insert into delivery_material(project,account,instance,repository_id,mr,sha,versions,reviews)
            values(?,?,?,?,?,?,?,?)
            """,files.entrySet().stream().map(e->new Object[]{project,account,git.host,repository,e.getKey().mr(),
                e.getKey().sha(),encode(e.getValue()),encode(approvals.getOrDefault(e.getKey(),List.of()))}).toList());
    }
    Stored material(String project,String account,Access source,ProjectEvidence.Merge selected) {
        return data.db.query("""
            select versions,reviews from delivery_material
            where project=? and account=? and instance=? and repository_id=? and mr=? and sha=?
            """,(r,i)->new Stored(decode(r.getString(1),new TypeReference<List<Version>>(){}),
                decode(r.getString(2),new TypeReference<List<Review>>(){})),
            project,account,git.host,source.id(),selected.mr(),selected.sha())
            .stream().findFirst().orElse(new Stored(List.of(),List.of()));
    }
    List<Review> materialHooks(String project,Access source,ProjectEvidence.Merge selected) {
        // Hook payloads are canonical, compact Review JSON. Also verify typed fields in ApprovalHistory.
        return data.db.query("""
            select payload from delivery_hook where project=? and (repository_id=? or (repository_id is null and ?))
            and payload like ? and payload like ?
            """,(r,i)->decode(r.getString(1),new TypeReference<Review>(){}),project,source.id(),source.primary(),
            "%\"mr\":"+selected.mr()+",%","%\"sha\":\""+selected.sha()+"\"%");
    }
    record Stored(List<Version> versions,List<Review> reviews) {}
    Stored history(String id,String account,Access source) {
        return data.db.query("select versions,reviews from delivery_repository_sync where project=? and account=? and instance=? and repository_id=?",(r,i)->new Stored(
            decode(r.getString(1),new TypeReference<List<Version>>(){}),decode(r.getString(2),new TypeReference<List<Review>>(){})),id,account,git.host,source.id())
            .stream().findFirst().orElse(new Stored(List.of(),List.of()));
    }
    List<Review> hooks(String id,Access source) {
        return data.db.query("select payload from delivery_hook where project=? and (repository_id=? or (repository_id is null and ?))",(r,i)->decode(r.getString(1),new TypeReference<Review>(){}),id,source.id(),source.primary);
    }
    @PostMapping(value="/gitlab-events",consumes="application/json")
    void webhook(@PathVariable String id,@RequestHeader("X-Gitlab-Token") String secret,@RequestBody JsonNode body) {
        data.tx.executeWithoutResult(tx->{
            long number=body.path("project").path("id").asLong();
            var rows=data.db.queryForList("""
                select p.repository_id,p.hook_secret,r.path,r.hook_secret as source_secret
                from delivery_project p left join delivery_repository r on r.project=p.id and r.instance=p.gitlab_host and r.repository_id=? and r.attached=true
                where p.id=? and p.gitlab_host=? for update of p
                """,number,id,git.host);
            if(rows.isEmpty()) throw new ResponseStatusException(FORBIDDEN);
            var row=rows.get(0);
            boolean primary=Objects.equals(number,row.get("repository_id"));
            if(!(row.get(primary || row.get("path")==null?"hook_secret":"source_secret") instanceof String expected) ||
                !MessageDigest.isEqual(secret.getBytes(StandardCharsets.UTF_8),expected.getBytes(StandardCharsets.UTF_8)))
                throw new ResponseStatusException(FORBIDDEN);
            if(row.get("path")==null || !body.path("project").path("id").isIntegralNumber() ||
                !body.path("project").path("path_with_namespace").asText().equals(row.get("path"))) throw new ResponseStatusException(BAD_REQUEST);
            String kind=body.path("object_kind").asText();
            if(!Set.of("merge_request","issue","confidential_issue").contains(kind)) return;
            var attrs=body.path("object_attributes"); String action=attrs.path("action").asText();
            int iid=attrs.path("iid").asInt();
            if(attrs.hasNonNull("target_project_id") && attrs.path("target_project_id").asLong()!=number)
                throw new ResponseStatusException(BAD_REQUEST);
            if(iid<=0 || !attrs.path("iid").isIntegralNumber() || !attrs.path("iid").canConvertToInt())
                throw new ResponseStatusException(BAD_REQUEST);
            String revision=UUID.randomUUID().toString();
            if(!kind.equals("merge_request")) {
                if(attrs.hasNonNull("project_id") && attrs.path("project_id").asLong()!=number)
                    throw new ResponseStatusException(BAD_REQUEST);
                if(data.db.update("update workbench_issue_change set revision=? where project=? and instance=? and repository_id=? and iid=?",
                        revision,id,git.host,number,iid)==0)
                    data.db.update("insert into workbench_issue_change values(?,?,?,?,?)",id,git.host,number,iid,revision);
                return;
            }
            if(data.db.update("update delivery_repository_change set revision=? where project=? and instance=? and repository_id=? and mr=?",revision,id,git.host,number,iid)==0)
                data.db.update("insert into delivery_repository_change values(?,?,?,?,?)",id,git.host,number,iid,revision);
            if(!Set.of("approved","unapproved").contains(action)) return;
            String sha=attrs.path("last_commit").path("id").asText();
            if(!sha.matches("[0-9a-fA-F]{40,64}")) throw new ResponseStatusException(BAD_REQUEST);
            Instant at;
            try {at=Instant.parse(attrs.path("actioned_at").asText(attrs.path("updated_at").asText()).replace(" UTC","Z").replace(' ','T'));}
            catch(java.time.format.DateTimeParseException e){throw new ResponseStatusException(BAD_REQUEST);}
            var review=new Review(iid,at,sha,action,body.path("user").path("username").asText(),"","");
            String key=UUID.nameUUIDFromBytes(((primary?"":number+"/")+encode(review)).getBytes(StandardCharsets.UTF_8)).toString();
            if(data.db.queryForList("select event_key from delivery_hook where project=? and event_key=?",String.class,id,key).isEmpty())
                data.db.update("insert into delivery_hook values(?,?,?,?)",id,key,encode(review),number);
        });
    }
}
