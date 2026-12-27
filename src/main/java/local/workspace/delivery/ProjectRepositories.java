package local.workspace.delivery;

import local.workspace.delivery.GitLab.Repository;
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
    record Selection(List<Long> repositoryIds) {}
    record Link(String repository) {}
    private final DeliveryDatabase data;
    private final PrivateProjects projects;
    private final RepositorySync sync;
    private final GitLab git;
    private final DeliveryTasks tasks;

    ProjectRepositories(DeliveryDatabase data,PrivateProjects projects,RepositorySync sync,GitLab git,DeliveryTasks tasks) {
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
    @DeleteMapping("/repositories/{number}")
    ResponseEntity<Detachment> detach(@PathVariable String id,@PathVariable long number,HttpServletRequest request) {
        String account=Accounts.current(request);
        projects.owner(id,account);
        return data.tx.execute(tx->{
            Long original=data.db.queryForObject("select repository_id from delivery_project where id=? for update",Long.class,id);
            if(!sync.repositories(id).contains(number)) throw new ResponseStatusException(NOT_FOUND);
            var blockers=tasks.dependingOn(id,number,original);
            if(!blockers.isEmpty()) {
                boolean visible=sync.verified(id,account,number)!=null;
                return ResponseEntity.status(CONFLICT)
                    .body(new Detachment("请先完成或取消相关交付任务",visible?blockers:List.of()));
            }
            data.db.update("""
                update delivery_repository set attached=false,hook_secret=null where project=? and instance=? and repository_id=?
                """,id,git.host,number);
            data.db.update("""
                update delivery_repository_sync set healthy=false,generation=? where project=? and instance=? and repository_id=?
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
        // The legacy command expects an initial sync. Never run it in a polling GET or under the association lock.
        String account=Accounts.current(request);
        for(long number:new LinkedHashSet<>(input.repositoryIds)) {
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
        return attach(id,account,token,ids.stream().map(allowed::get).toList());
    }
    private Map<String,Object> attach(String id,String account,GitLab.Token token,List<Repository> selection) {
        return data.tx.execute(tx->{
            var current=data.db.queryForMap("select repository,repository_id,gitlab_host,hook_secret from delivery_project where id=? for update",id);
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
                    update delivery_repository set attached=true,path=? where project=? and instance=? and repository_id=?
                    """,repo.path(),id,git.host,repo.id());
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
            var response=attach(id,account,token,List.of(candidate));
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
