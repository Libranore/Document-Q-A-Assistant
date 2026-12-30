package local.workspace.delivery;

import java.util.*;
import java.util.stream.Collectors;
import org.springframework.web.server.ResponseStatusException;

// Only revisit sources of explicitly checked duties. All projects share one time and request budget.
final class TodoSources {
    private static final int MAX_TARGETS=32;
    private static final int MAX_RECORDS=16;
    private record Repository(String project,long id) {}
    record Target(String project,long repository,String path,int iid,String digest) {}

    static Set<Target> targets(String project,DeliveryTasks.View view,GitLab.TodoReads reads) {
        if(view.issueRepositoryId()==null) return Set.of();
        var targets=new LinkedHashSet<Target>();
        targets.add(new Target(project,view.issueRepositoryId(),"/issues",view.target().issue(),null));
        for(var mr:view.mergeRequests())
            targets.add(new Target(project,mr.repositoryId(),"/merge_requests",mr.mr(),null));
        // CI and manual test records can disappear independently of their parent issue or MR.
        // Retain only pinned identifiers and digests, never tokens or response bodies.
        reads.pinned().forEach(read->{
            String path=read.path();
            if(path.matches("/merge_requests/[0-9]+") && read.body().hasNonNull("sha")) {
                int iid=read.body().path("iid").asInt();
                var mr=new Target(project,read.repository(),"/merge_requests",iid,null);
                if(targets.remove(mr)) targets.add(new Target(project,read.repository(),mr.path,iid,read.body().get("sha").asText()));
            }
            if(path.matches("/merge_requests/[0-9]+/(approval_state|approvals|notes/[0-9]+|versions/[0-9]+)") ||
                path.startsWith("/repository/files/") ||
                path.matches("/jobs/[0-9]+/artifacts/delivery-(tests|trace)[.]json") ||
                path.matches("/issues/[0-9]+/notes/[0-9]+") && read.body().path("body").asText().strip().startsWith("交付测试\n"))
                targets.add(new Target(project,read.repository(),path,0,EvidenceSearch.digest(read.body().toString())));
        });
        return Set.copyOf(targets);
    }

    static Set<Target> readable(String account,RepositorySync sync,Set<Target> targets) {
        if(targets.isEmpty()) return Set.of();
        var groups=new LinkedHashMap<Repository,List<Target>>();
        targets.stream().limit(MAX_TARGETS).forEach(target->
            groups.computeIfAbsent(new Repository(target.project,target.repository),key->new ArrayList<>()).add(target));
        var readable=new HashSet<Target>();
        try(var reads=sync.git.beginTodos()) {
            for(var entry:groups.entrySet()) {
                var repo=entry.getKey();
                try {
                    var access=sync.verified(repo.project,account,repo.id);
                    if(access==null || !access.healthy()) continue;
                    var sources=entry.getValue();
                    for(String path:List.of("/issues","/merge_requests")) {
                        var ids=sources.stream().filter(t->path.equals(t.path))
                            .map(t->"&iids[]="+t.iid).collect(Collectors.joining());
                        if(ids.isEmpty()) continue;
                        var rows=sync.git.optional(access.token(),GitLab.project(access.repository())+path+
                            "?scope=all&state=all&per_page="+MAX_TARGETS+ids);
                        if(!rows.isArray()) continue;
                        for(var row:rows) {
                            var iid=row.path("iid");
                            if(!iid.isIntegralNumber() || !iid.canConvertToInt()) continue;
                            var target=new Target(repo.project,repo.id,path,iid.intValue(),null);
                            if(path.equals("/merge_requests") && row.hasNonNull("sha") && !sources.contains(target))
                                target=new Target(repo.project,repo.id,path,iid.intValue(),row.path("sha").asText());
                            if(!sources.contains(target)) continue;
                            if(path.equals("/merge_requests") &&
                                !new DeliveryTasks.MergeRequestId(repo.id,target.iid).matches(row)) continue;
                            readable.add(target);
                        }
                    }
                    // GitLab has no multi-artifact read. Share a fixed set of probes per repository,
                    // regardless of duty count. Unchecked records cannot authorize a verdict.
                    var paths=sources.stream().filter(t->t.iid==0 && t.digest!=null).map(Target::path).distinct()
                        .limit(MAX_RECORDS).toList();
                    for(String path:paths) {
                        var live=sync.git.optional(access.token(),GitLab.project(access.repository())+path);
                        if(!live.isNull()) readable.add(new Target(repo.project,repo.id,path,0,EvidenceSearch.digest(live.toString())));
                    }
                } catch(ResponseStatusException unavailable) { /* Unchecked sources remain unknown. */ }
            }
        } catch(GitLab.BudgetExceeded exhausted) { /* Keep only independently verified sources. */ }
        return readable;
    }
}
