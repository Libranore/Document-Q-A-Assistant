package local.workspace.delivery;

import local.workspace.delivery.GitLab.Repository;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.core.JsonToken;
import com.fasterxml.jackson.databind.DeserializationContext;
import com.fasterxml.jackson.databind.JsonDeserializer;
import com.fasterxml.jackson.databind.annotation.JsonDeserialize;
import java.io.IOException;
import jakarta.servlet.http.HttpServletRequest;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.http.ResponseEntity;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@RequestMapping("/api/projects/{id}")
@ConditionalOnProperty(name="delivery.jdbc-url")
class ProjectRepositories {
    record Listing(List<?> repositories,boolean partial) {}
    record Source(long id,String path,String url,boolean connected,String lastSuccess) {}
    static final class RepositoryId extends JsonDeserializer<Long> {
        @Override public Long deserialize(JsonParser input,DeserializationContext context) throws IOException {
            if((input.hasToken(JsonToken.VALUE_NUMBER_INT) || input.hasToken(JsonToken.VALUE_STRING))
                    && input.getText().matches("[1-9][0-9]{0,18}")) {
                try { return Long.valueOf(input.getText()); }
                catch(NumberFormatException overflow) { /* outside the supported id range */ }
            }
            return context.reportInputMismatch(Long.class,"Expected positive integer repository ID");
        }
    }
    record Selection(@JsonDeserialize(contentUsing=RepositoryId.class) List<Long> repositoryIds) {}
    record Link(String repository) {}
    private final DeliveryDatabase data;
    private final PrivateProjects projects;
    private final RepositorySync sync;
    private final GitLab git;
    private final DeliveryTasks tasks;
    private final BatchJobs batches;

    ProjectRepositories(DeliveryDatabase data,PrivateProjects projects,RepositorySync sync,GitLab git,DeliveryTasks tasks,BatchJobs batches) {
        this.batches=batches;
        this.tasks=tasks;
        this.data=data; this.projects=projects; this.sync=sync; this.git=git;
    }
    private Map<Long,Repository> candidates(GitLab.Token token,Set<Long> requested) {
        if(token==null) throw new ResponseStatusException(FORBIDDEN);
        var result=new LinkedHashMap<Long,Repository>();
        for(var project:git.list(token,"/projects?membership=true&simple=true")) {
            if(requested!=null && !requested.contains(project.path("id").asLong())) continue;
            var repo=git.readable(token,project);
            if(repo!=null) result.put(repo.id(),repo);
        }
        return result;
    }
    // Read only the saved sync position after checking the viewer's current access.
    // Unlike the legacy listing, opening this view must never start a history scan.
    record Position(String id,String path,boolean connected,boolean failed,String lastSuccess) {}
    record Choice(String id,String path) {}
    record Coverage(String instance,String revision,boolean authorized,boolean legacy,boolean paused,
                    boolean partial,List<Position> repositories,List<Choice> choices,List<JobCenter.Job> batches) {}
    record Change(String instance,String revision,@JsonDeserialize(contentUsing=RepositoryId.class) List<Long> repositoryIds) {}

    @GetMapping("/repository-coverage")
    Coverage coverage(@PathVariable String id,HttpServletRequest request) {
        return snapshot(id,Accounts.current(request),false);
    }
    @GetMapping("/repository-coverage/choices")
    Coverage choices(@PathVariable String id,HttpServletRequest request) {
        String account=Accounts.current(request);
        projects.owner(id,account);
        return snapshot(id,account,true);
    }
    Coverage snapshot(String id,String account,boolean choosing) {
        projects.require(id,account);
        var state=sync.status(id,account);
        boolean authorized=state.gitlab()!=null && !state.expired();
        var verified=new HashMap<Long,String>();
        boolean unknown=false;
        if(!state.paused() && (authorized || state.legacyConnection())) {
            for(long number:sync.repositories(id)) {
                try {
                    var source=sync.verified(id,account,number);
                    if(source!=null) verified.put(number,source.repository());
                } catch(ResponseStatusException e) {
                    if(!e.getStatusCode().is5xxServerError()) throw e;
                    unknown=true;
                    // No name or timestamp when even the current permission cannot be checked.
                }
            }
        }
        var choices=new ArrayList<Choice>();
        if(choosing && authorized) {
            for(var repo:candidates(sync.personal.current(account),null).values())
                choices.add(new Choice(Long.toString(repo.id()),repo.path()));
        }
        // A preceding repository can be detached or renamed while the next check is in flight.
        // Re-read the live associations and per-account state together, without counting hidden sources.
        var positions=data.db.query("""
            select s.repository_id,r.path,s.healthy,s.sync_failed,s.last_success from delivery_repository_sync s
            join delivery_repository r on r.project=s.project and r.instance=s.instance and r.repository_id=s.repository_id
            join delivery_connection c on c.project=s.project and c.account=s.account
            where s.project=? and s.account=? and s.instance=? and r.attached=true and c.paused=false
            order by s.repository_id
            """,(r,i)->new Position(r.getString(1),r.getString(2),r.getBoolean(3),r.getBoolean(4),r.getString(5)),
            id,account,git.host).stream()
            .filter(row->row.path().equals(verified.get(Long.valueOf(row.id())))).toList();
        if(choosing) projects.owner(id,account);
        else projects.require(id,account);
        boolean partial=unknown || positions.stream().anyMatch(source->!source.connected());
        return new Coverage(git.host,Long.toString(sync.personal.revision(account)),authorized,
            state.legacyConnection(),state.paused(),partial,positions,choices,
            batches.repositories(account,id,git.host,positions));
    }

    @PostMapping(value="/repository-coverage/background",consumes="application/json")
    @ResponseStatus(ACCEPTED)
    BatchJobs.Receipt background(@PathVariable String id,@RequestBody Change input,HttpServletRequest request) {
        String account=Accounts.current(request);
        projects.require(id,account);
        long revision=sync.personal.revision(account);
        if(!git.host.equals(input.instance()) || !Long.toString(revision).equals(input.revision()))
            throw new ResponseStatusException(CONFLICT);
        var ids=input.repositoryIds();
        if(ids==null || ids.isEmpty() || ids.size()>50 || ids.stream().anyMatch(n->n==null || n<=0)
            || ids.stream().distinct().count()!=ids.size()) throw new ResponseStatusException(BAD_REQUEST);
        var targets=new TreeSet<String>();
        for(long number:ids) {
            if(sync.verified(id,account,number)==null) throw new ResponseStatusException(NOT_FOUND);
            targets.add(Long.toString(number));
        }
        var connection=data.db.queryForList("""
            select generation from delivery_connection where account=? and project=? and not paused
            """,String.class,account,id).stream().findFirst().orElseThrow(()->new ResponseStatusException(CONFLICT));
        GitLabReadGuard.requireCurrent(request,sync.personal,account);
        return batches.repositories(account,id,git.host,revision,connection,targets);
    }

    @PostMapping(value="/repository-coverage/{action:associate|detach|sync}",consumes="application/json")
    Map<String,Boolean> change(@PathVariable String id,@PathVariable String action,
                              @RequestBody Change input,HttpServletRequest request) {
        String account=Accounts.current(request);
        if(action.equals("sync")) projects.require(id,account);
        else projects.owner(id,account);
        if(!git.host.equals(input.instance()) || !Long.toString(sync.personal.revision(account)).equals(input.revision()))
            throw new ResponseStatusException(CONFLICT);
        switch(action) {
            case "associate" -> associateOnly(id,new Selection(input.repositoryIds()),request);
            case "detach" -> {
                var ids=input.repositoryIds();
                if(ids==null || ids.size()!=1 || ids.get(0)==null || ids.get(0)<=0)
                    throw new ResponseStatusException(BAD_REQUEST);
                if(sync.verified(id,account,ids.get(0))==null) throw new ResponseStatusException(NOT_FOUND);
                if(!detach(id,ids.get(0),request).getStatusCode().is2xxSuccessful())
                    throw new ResponseStatusException(CONFLICT,"请先核对相关交付任务");
            }
            case "sync" -> {
                var state=sync.status(id,account);
                if(state.paused() || !state.legacyConnection() && (state.gitlab()==null || state.expired()))
                    throw new ResponseStatusException(FORBIDDEN);
                sync.reconcile(id,account);
            }
            default -> throw new ResponseStatusException(BAD_REQUEST);
        }
        projects.require(id,account);
        // Do not expose webhook secrets or task titles through the workbench.
        return Map.of("processed",true);
    }

    @GetMapping("/repository-candidates")
    Listing candidates(@PathVariable String id,HttpServletRequest request) {
        String account=Accounts.current(request);
        if(!projects.require(id,account).creator().equals(account)) return linked(id,request);
        var token=sync.personal.current(account);
        if(token==null) return new Listing(List.of(),true);
        return new Listing(List.copyOf(candidates(token,null).values()),false);
    }
    @GetMapping("/repositories")
    Listing linked(@PathVariable String id,HttpServletRequest request) {
        String account=Accounts.current(request);
        projects.require(id,account);
        var state=sync.status(id,account);
        var ids=sync.associated(id,account);
        if(state.paused() || ids.isEmpty()) return new Listing(List.of(),state.associated());
        var visible=new ArrayList<Source>();
        for(long number:ids) {
            try {
                var source=sync.verified(id,account,number);
                if(source!=null) visible.add(new Source(number,source.repository(),git.host+"/"+source.repository(),source.healthy(),source.lastSuccess()));
            } catch(GitLab.InvalidCredential revoked) {
                return new Listing(List.of(),true);
            } catch(ResponseStatusException unavailable) {
                if(!unavailable.getStatusCode().is5xxServerError()) throw unavailable;
            }
        }
        projects.require(id,account);
        return new Listing(visible,visible.size()<ids.size() || visible.stream().anyMatch(r->!r.connected));
    }
    record Detachment(String message,List<String> tasks) {}
    // Serialize the final check with credential replacement before modifying project or sync rows.
    private void lockAuthorization(HttpServletRequest request,String account) {
        data.db.queryForObject("select gitlab_revision from delivery_account where account=? for update",Long.class,account);
        GitLabReadGuard.requireCurrent(request,sync.personal,account);
    }
    @DeleteMapping("/repositories/{number}")
    ResponseEntity<Detachment> detach(@PathVariable String id,@PathVariable long number,HttpServletRequest request) {
        String account=Accounts.current(request);
        projects.owner(id,account);
        return data.tx.execute(tx->{
            lockAuthorization(request,account);
            Long original=data.db.queryForObject("select repository_id from delivery_project where id=? for update",Long.class,id);
            projects.owner(id,account);
            if(!sync.repositories(id).contains(number)) throw new ResponseStatusException(NOT_FOUND);
            var blockers=tasks.dependingOn(id,number,original);
            if(!blockers.isEmpty()) {
                boolean visible=sync.verified(id,account,number)!=null;
                return ResponseEntity.status(CONFLICT)
                    .body(new Detachment("请先完成或取消相关交付任务",visible?blockers:List.of()));
            }
            data.db.update("""
                update delivery_repository set attached=false,hook_secret=null,batch_revision=batch_revision+1 where project=? and instance=? and repository_id=?
                """,id,git.host,number);
            data.db.update("""
                update delivery_repository_sync set healthy=false,sync_failed=false,generation=? where project=? and instance=? and repository_id=?
                """,UUID.randomUUID().toString(),id,git.host,number);
            data.db.update("delete from delivery_repository_change where project=? and instance=? and repository_id=?",id,git.host,number);
            if(Objects.equals(original,number)) {
                data.db.update("update delivery_connection set healthy=false,last_success=null where project=?",id);
                data.db.update("update delivery_project set hook_secret=? where id=?",UUID.randomUUID().toString(),id);
            }
            return ResponseEntity.ok(new Detachment("已解除关联",List.of()));
        });
    }
    @PostMapping(value="/repositories",consumes="application/json")
    Map<String,Object> associate(@PathVariable String id,@RequestBody Selection input,HttpServletRequest request) {
        var result=associateOnly(id,input,request);
        // Only the legacy command initializes sync. Polls verify access, and the workbench
        // separately schedules its first sync. Never hold the association lock during GitLab I/O.
        String account=Accounts.current(request);
        for(long number:new LinkedHashSet<>(input.repositoryIds())) {
            GitLabReadGuard.requireCurrent(request,sync.personal,account);
            try {
                sync.access(id,account,number);
            } catch(ResponseStatusException unavailable) {
                if(!unavailable.getStatusCode().is5xxServerError()) throw unavailable;
            }
        }
        projects.owner(id,account);
        return result;
    }
    private Map<String,Object> associateOnly(String id,Selection input,HttpServletRequest request) {
        String account=Accounts.current(request);
        projects.owner(id,account);
        if(input.repositoryIds==null || input.repositoryIds.isEmpty() || input.repositoryIds.stream().anyMatch(n->n==null || n<=0))
            throw new ResponseStatusException(BAD_REQUEST);
        var ids=new LinkedHashSet<>(input.repositoryIds);
        var token=sync.personal.current(account);
        var allowed=candidates(token,ids);
        if(!allowed.keySet().containsAll(ids)) throw new ResponseStatusException(FORBIDDEN);
        return attach(request,id,account,token,ids.stream().map(allowed::get).toList());
    }
    private Map<String,Object> attach(HttpServletRequest request,String id,String account,GitLab.Token token,List<Repository> selection) {
        return data.tx.execute(tx->{
            lockAuthorization(request,account);
            var current=data.db.queryForMap("select repository,repository_id,gitlab_host,hook_secret from delivery_project where id=? for update",id);
            projects.owner(id,account);
            if(data.db.queryForList("""
                select user_id from delivery_gitlab_binding where account=? and instance=? and credential=?
                and (expires_at is null or expires_at<>0) for update
                """,Long.class,account,git.host,token.lease().credential()).isEmpty()) throw new ResponseStatusException(FORBIDDEN);
            var response=new HashMap<String,Object>();
            // Keep the original source for old bookmarks, webhooks and single-repository workflows.
            if(current.get("repository")==null || current.get("repository_id")==null && current.get("gitlab_host")!=null) {
                var first=selection.get(0);
                String secret=UUID.randomUUID().toString();
                data.db.update("update delivery_project set repository=?,repository_id=?,gitlab_host=?,hook_secret=? where id=?",
                    first.path(),first.id(),git.host,secret,id);
                response.put("hookSecret",secret);
            } else if(!git.host.equals(current.get("gitlab_host"))) throw new ResponseStatusException(CONFLICT);
            else if(selection.stream().anyMatch(repo->Objects.equals(repo.id(),current.get("repository_id"))))
                response.put("hookSecret",(String)current.get("hook_secret"));
            var secrets=new LinkedHashMap<Long,String>();
            Long primary=data.db.queryForObject("select repository_id from delivery_project where id=?",Long.class,id);
            for(var repo:selection) {
                saveAssociation(data,id,git.host,repo.id(),repo.path(),false);
                data.db.update("""
                    update delivery_repository set attached=true,path=?,
                    batch_revision=batch_revision+case when path=? then 0 else 1 end
                    where project=? and instance=? and repository_id=?
                    """,repo.path(),repo.path(),id,git.host,repo.id());
                if(Objects.equals(primary,repo.id())) {
                    data.db.update("update delivery_project set repository=? where id=?",repo.path(),id);
                    secrets.put(repo.id(),(String)response.get("hookSecret"));
                }
                else {
                    data.db.update("""
                        update delivery_repository set hook_secret=? where project=? and instance=? and repository_id=? and hook_secret is null
                        """,UUID.randomUUID().toString(),id,git.host,repo.id());
                    secrets.put(repo.id(),data.db.queryForObject("""
                        select hook_secret from delivery_repository where project=? and instance=? and repository_id=?
                        """,String.class,id,git.host,repo.id()));
                }
            }
            response.put("hookSecrets",secrets);
            return response;
        });
    }
    static void saveAssociation(DeliveryDatabase data,String id,String host,long number,String path,boolean legacy) {
        data.db.update("""
            insert into delivery_repository(project,instance,repository_id,path,legacy_references) values(?,?,?,?,?) on conflict do nothing
            """,id,host,number,path,legacy);
    }

    // The old client submits a path before it has a token. This is only a pending
    // path until the creator proves repository access and pins its numeric ID.
    @PostMapping(value="/repository",consumes="application/json")
    Map<String,Object> link(@PathVariable String id,@RequestBody Link input,HttpServletRequest request) {
        String account=Accounts.current(request);
        projects.owner(id,account);
        String repo=input.repository;
        if(!GitLab.validPath(repo)) throw new ResponseStatusException(BAD_REQUEST);
        if(sync.authorization(account).gitlab()!=null) {
            var token=sync.personal.current(account);
            var candidate=candidates(token,null).values().stream().filter(r->repo.equals(r.path())).findFirst()
                .orElseThrow(()->new ResponseStatusException(FORBIDDEN));
            var response=attach(request,id,account,token,List.of(candidate));
            response.put("repository",repo);
            return response;
        }
        return data.tx.execute(status->{
            var current=data.db.queryForMap("select repository,repository_id,gitlab_host from delivery_project where id=? for update",id);
            if(current.get("repository_id")!=null || current.get("repository")!=null && current.get("gitlab_host")==null)
                throw new ResponseStatusException(CONFLICT);
            if(!repo.equals(current.get("repository")))
                data.db.update("update delivery_project set repository=?,hook_secret=?,gitlab_host=? where id=?",repo,UUID.randomUUID().toString(),git.host,id);
            return Map.of("repository",repo,"hookSecret",data.db.queryForObject("select hook_secret from delivery_project where id=?",String.class,id));
        });
    }
}
