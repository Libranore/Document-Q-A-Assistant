package local.workspace.delivery;

import com.fasterxml.jackson.core.type.TypeReference;
import java.util.*;
import java.util.stream.Collectors;
import org.springframework.stereotype.Component;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.server.ResponseStatusException;
import static local.workspace.delivery.WorkbenchSummary.*;
import static local.workspace.delivery.DeliveryTasks.MergeRequestId;
import static org.springframework.http.HttpStatus.CONFLICT;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class SummaryEvidence {
    private final DeliveryDatabase data;
    private final RepositorySync sync;
    private final MemberTokens tokens;

    SummaryEvidence(DeliveryDatabase data,RepositorySync sync,MemberTokens tokens) {
        this.data=data;
        this.sync=sync;
        this.tokens=tokens;
    }

    private record Link(long id,String path,String generation,String connection,boolean personal) {}

    // A snapshot contains evidence collected under a different principal. Start with
    // the locked selection and currently attached repositories, never snapshot text.
    private List<Link> links(String project,String account) {
        return data.db.query("""
            select r.repository_id,r.path,s.generation,c.generation,
              (c.oauth or r.repository_id<>p.repository_id or p.repository_id is null)
            from delivery_repository r join delivery_project p on p.id=r.project and p.gitlab_host=r.instance
              join delivery_member m on m.project=p.id and m.accepted=true
              join delivery_connection c on c.project=p.id and c.account=m.account and c.paused=false
              join delivery_repository_sync s on s.project=p.id and s.account=m.account
                and s.instance=r.instance and s.repository_id=r.repository_id
            where p.id=? and m.account=? and r.instance=? and r.attached=true and s.healthy=true
            order by r.repository_id
            """,(r,i)->new Link(r.getLong(1),r.getString(2),r.getString(3),r.getString(4),r.getBoolean(5)),
            project,account,sync.git.host);
    }

    private List<MergeRequestId> selection(String project,String task) {
        return data.db.queryForObject("""
            select merge_requests,issue_repository_id,mr from delivery_task where project=? and id=?
            """,(r,i)->{
                if(r.getString(1)!=null) return sync.decode(r.getString(1),new TypeReference<List<MergeRequestId>>(){});
                Long id=r.getObject(2,Long.class);
                return id!=null && r.getInt(3)>0 ? List.of(new MergeRequestId(id,r.getInt(3))) : List.<MergeRequestId>of();
            },project,task);
    }

    private GitLab.Token credential(Link link,String project,String account) {
        if(link.personal) return sync.personal.current(account);
        return data.db.query("""
            select credential from delivery_connection where project=? and account=? and generation=? and oauth=false
            """,(r,i)->new GitLab.Token(tokens.open(project+"/"+account,r.getString(1)),false,null,0),
            project,account,link.connection).stream().findFirst().orElse(null);
    }

    Evidence read(String project,String task,String account) {
        var picks=selection(project,task);
        var sources=new ArrayList<Source>();
        var used=new ArrayList<Link>();
        for(var link:links(project,account)) {
            var ids=picks.stream().filter(p->p.repositoryId()==link.id).limit(50).toList();
            if(ids.isEmpty()) continue;
            try {
                var token=credential(link,project,account);
                if(token==null) continue;
                String root=GitLab.project(Long.toString(link.id));
                var repo=sync.git.readable(token,sync.git.optional(token,root));
                if(repo==null || repo.id()!=link.id || !repo.path().equals(link.path)) continue;
                // One bounded permission probe per repository in the explicitly opened drawer.
                // Do not sync, look up individual reports, or issue per-MR reads.
                String filter=ids.stream().map(p->"&iids[]="+p.mr()).collect(Collectors.joining());
                var merges=sync.git.optional(token,root+"/merge_requests?scope=all&state=all&per_page=50"+filter);
                if(!merges.isArray()) continue;
                for(var merge:merges) {
                    if(ids.stream().noneMatch(p->p.matches(merge))) continue;
                    sources.add(new Source(repo.path(),merge.path("iid").asInt(),merge.path("sha").textValue(),
                        merge.path("updated_at").textValue()));
                    used.add(link);
                }
            } catch(ResponseStatusException e) {
                if(e.getStatusCode()==CONFLICT) throw e;
                // A failed source cannot invalidate independently readable local facts.
            }
        }
        if(!used.isEmpty() && (!links(project,account).containsAll(used) || !selection(project,task).equals(picks)))
            throw new ResponseStatusException(CONFLICT);
        // This subset never claims to establish the full report or disclose hidden counts.
        return new Evidence(sources.isEmpty()?"unknown":"partial",sources);
    }
}
