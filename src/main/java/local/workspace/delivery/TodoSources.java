package local.workspace.delivery;

import java.util.*;
import java.util.stream.Collectors;
import org.springframework.web.server.ResponseStatusException;

// Only revisit distinct sources of explicitly checked duties, never the task list or
// the report engine. All projects share one time and request budget.
final class TodoSources {
    record Target(String project,long repository,boolean issue,int iid) {}
    private record Repository(String project,long id) {}

    static Set<Target> readable(String account,RepositorySync sync,Set<Target> targets) {
        if(targets.isEmpty()) return Set.of();
        var groups=new LinkedHashMap<Repository,List<Target>>();
        targets.stream().limit(32).forEach(target->
            groups.computeIfAbsent(new Repository(target.project,target.repository),key->new ArrayList<>()).add(target));
        var readable=new HashSet<Target>();
        try(var reads=sync.git.beginTodos()) {
            for(var entry:groups.entrySet()) {
                var repo=entry.getKey();
                try {
                    var access=sync.verified(repo.project,account,repo.id);
                    if(access==null || !access.healthy()) continue;
                    var ids=entry.getValue().stream().filter(Target::issue)
                        .map(t->"&iids[]="+t.iid).collect(Collectors.joining());
                    if(!ids.isEmpty()) {
                        var issues=sync.git.optional(access.token(),GitLab.project(access.repository())+
                            "/issues?scope=all&state=all&per_page=32"+ids);
                        if(issues.isArray()) for(var issue:issues) {
                            var target=new Target(repo.project,repo.id,true,issue.path("iid").asInt());
                            if(entry.getValue().contains(target)) readable.add(target);
                        }
                    }
                    for(var target:entry.getValue()) if(!target.issue) {
                        var merge=sync.git.optional(access.token(),GitLab.mr(access.repository(),target.iid));
                        if(new DeliveryTasks.MergeRequestId(repo.id,target.iid).matches(merge)) readable.add(target);
                    }
                } catch(ResponseStatusException unavailable) { /* Unchecked sources remain unknown. */ }
            }
        } catch(GitLab.BudgetExceeded exhausted) { /* Keep only independently verified sources. */ }
        return readable;
    }
}
