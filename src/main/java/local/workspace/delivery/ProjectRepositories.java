package local.workspace.delivery;

import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.http.HttpServletRequest;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@RequestMapping("/api/projects/{id}")
@ConditionalOnProperty(name="delivery.jdbc-url")
class ProjectRepositories {
    record Repository(long id,String path,String url) {}
    record Listing(List<Repository> repositories,boolean partial) {}
    record Selection(List<Long> repositoryIds) {}
    record Link(String repository) {}
    private final DeliveryDatabase data;
    private final PrivateProjects projects;
    private final RepositorySync sync;
    private final GitLab git;

    ProjectRepositories(DeliveryDatabase data,PrivateProjects projects,RepositorySync sync,GitLab git) {
        this.data=data; this.projects=projects; this.sync=sync; this.git=git;
    }
    static boolean validPath(String path) {
        return path!=null && path.length()<=500 && path.matches("[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)+") &&
            Arrays.stream(path.split("/")).noneMatch(part->part.equals(".") || part.equals(".."));
    }
    private Repository readable(GitLab.Token token,JsonNode project) {
        var number=project.path("id");
        String path=project.path("path_with_namespace").textValue();
        if(!number.isIntegralNumber() || !number.canConvertToLong() || number.longValue()<=0 || !validPath(path)) return null;
        // Project metadata can be visible even when repository contents are private.
        var tree=git.optional(token,GitLab.project(number.asText())+"/repository/tree?per_page=1");
        return tree.isArray()?new Repository(number.longValue(),path,git.host+"/"+path):null;
    }
    private Map<Long,Repository> candidates(GitLab.Token token,Set<Long> requested) {
        if(token==null) throw new ResponseStatusException(FORBIDDEN);
        var result=new LinkedHashMap<Long,Repository>();
        for(var project:git.list(token,"/projects?membership=true&simple=true")) {
            if(requested!=null && !requested.contains(project.path("id").asLong())) continue;
            var repo=readable(token,project);
            if(repo!=null) result.put(repo.id,repo);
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
        var state=sync.initialize(id,account);
        var ids=data.db.queryForList("""
            select repository_id from delivery_repository where project=? and instance=? order by repository_id
            """,Long.class,id,git.host);
        if(state.paused() || ids.isEmpty()) return new Listing(List.of(),state.associated());
        if(state.legacyConnection()) {
            var access=sync.access(id,account);
            if(access==null) return new Listing(List.of(),true);
            return new Listing(List.of(new Repository(access.token().id(),access.repository(),git.host+"/"+access.repository())),ids.size()>1);
        }
        var token=sync.personal.current(account);
        if(token==null) return new Listing(List.of(),true);
        var visible=new ArrayList<Repository>();
        for(long number:ids) {
            try {
                var repo=readable(token,git.optional(token,GitLab.project(Long.toString(number))));
                if(repo!=null && number==repo.id) visible.add(repo);
            } catch(GitLab.InvalidCredential revoked) {
                return new Listing(List.of(),true);
            } catch(ResponseStatusException unavailable) {
                if(!unavailable.getStatusCode().is5xxServerError()) throw unavailable;
            }
        }
        projects.require(id,account);
        return new Listing(visible,visible.size()<ids.size());
    }
    @PostMapping(value="/repositories",consumes="application/json")
    Map<String,String> associate(@PathVariable String id,@RequestBody Selection input,HttpServletRequest request) {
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
    private Map<String,String> attach(String id,String account,GitLab.Token token,List<Repository> selection) {
        return data.tx.execute(tx->{
            var current=data.db.queryForMap("select repository,repository_id,gitlab_host,hook_secret from delivery_project where id=? for update",id);
            if(data.db.queryForList("""
                select user_id from delivery_gitlab_binding where account=? and instance=? and credential=?
                and (expires_at is null or expires_at<>0) for update
                """,Long.class,account,git.host,token.lease().credential()).isEmpty()) throw new ResponseStatusException(FORBIDDEN);
            var response=new HashMap<String,String>();
            // Keep the original source for old bookmarks, webhooks and single-repository workflows.
            if(current.get("repository")==null || current.get("repository_id")==null && current.get("gitlab_host")!=null) {
                var first=selection.get(0);
                String secret=UUID.randomUUID().toString();
                data.db.update("update delivery_project set repository=?,repository_id=?,gitlab_host=?,hook_secret=? where id=?",
                    first.path,first.id,git.host,secret,id);
                response.put("hookSecret",secret);
            } else if(!git.host.equals(current.get("gitlab_host"))) throw new ResponseStatusException(CONFLICT);
            else if(selection.stream().anyMatch(repo->Objects.equals(repo.id,current.get("repository_id"))))
                response.put("hookSecret",(String)current.get("hook_secret"));
            for(var repo:selection) saveAssociation(data,id,git.host,repo.id,repo.path);
            return response;
        });
    }
    static void saveAssociation(DeliveryDatabase data,String id,String host,long number,String path) {
        data.db.update("""
            insert into delivery_repository(project,instance,repository_id,path) values(?,?,?,?) on conflict do nothing
            """,id,host,number,path);
    }

    // The old client submits a path before it has a token. This is only a pending
    // path until the creator proves repository access and pins its numeric ID.
    @PostMapping(value="/repository",consumes="application/json")
    Map<String,String> link(@PathVariable String id,@RequestBody Link input,HttpServletRequest request) {
        String account=Accounts.current(request);
        projects.owner(id,account);
        String repo=input.repository;
        if(!validPath(repo)) throw new ResponseStatusException(BAD_REQUEST);
        if(sync.authorization(account).gitlab()!=null) {
            var token=sync.personal.current(account);
            var candidate=candidates(token,null).values().stream().filter(r->repo.equals(r.path)).findFirst()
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
