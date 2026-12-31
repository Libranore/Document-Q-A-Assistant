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

    private record Link(long id,String path,String generation,String connection,boolean personal,boolean primary) {}

    // A snapshot contains evidence collected under a different principal. Start with
    // the locked selection and currently attached repositories, never snapshot text.
    private List<Link> links(String project,String account) {
        return data.db.query("""
            select r.repository_id,r.path,s.generation,c.generation,
              (c.oauth or r.repository_id<>p.repository_id or p.repository_id is null),r.repository_id=p.repository_id
            from delivery_repository r join delivery_project p on p.id=r.project and p.gitlab_host=r.instance
              join delivery_member m on m.project=p.id and m.accepted=true
              join delivery_connection c on c.project=p.id and c.account=m.account and c.paused=false
              join delivery_repository_sync s on s.project=p.id and s.account=m.account
                and s.instance=r.instance and s.repository_id=r.repository_id
            where p.id=? and m.account=? and r.instance=? and r.attached=true and s.healthy=true
            order by r.repository_id
            """,(r,i)->new Link(r.getLong(1),r.getString(2),r.getString(3),r.getString(4),r.getBoolean(5),r.getBoolean(6)),
            project,account,sync.git.host);
    }

    // Only revalidate opaque handles for sources that were actually displayed.
    // A change in another repository must not invalidate a partial preview.
    private String accessKey(String project,String account,Link link) {
        // A normal sync rotates the read fence even if the connection and
        // visible facts are unchanged. Keep that fence only on in-flight reads.
        return EvidenceSearch.digest(sync.encode(List.of(project,account,link.id,link.path,link.connection,link.personal)));
    }
    void requireSources(String project,String account,List<String> shown) {
        if(shown.isEmpty()) return;
        var current=links(project,account).stream().map(link->accessKey(project,account,link)).collect(Collectors.toSet());
        if(!current.containsAll(shown)) throw new ResponseStatusException(CONFLICT);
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

    record Findings(Evidence evidence, String reason, String nextAction) {}

    Findings read(String project,String task,String account) {
        return read(project,task,account,selection(project,task),sync.personal.readVersion(account),true);
    }

    private Findings read(String project,String task,String account,List<MergeRequestId> picks,
                          PersonalAuthorization.ReadVersion authorization,boolean allowRefresh) {
        var sources=new ArrayList<Source>();
        var used=new ArrayList<Link>();
        boolean checking=false,conflict=false,draft=false;
        for(var link:links(project,account)) {
            var ids=picks.stream().filter(p->p.repositoryId()==link.id).limit(50).toList();
            if(ids.isEmpty()) continue;
            try {
                var token=credential(link,project,account);
                if(token==null) continue;
                String root=GitLab.project(Long.toString(link.id));
                var repo=sync.git.readable(token,sync.git.optional(token,root));
                if(repo==null || repo.id()!=link.id || !repo.path().equals(link.path)) {
                    // Other devices check the same local source state. Invalidate only
                    // this reader's observed generation, never a newer connection.
                    sync.unavailable(project,account,link.id,link.generation,link.primary);
                    continue;
                }
                // One bounded permission probe per repository in the explicitly opened drawer.
                // Do not sync, look up individual reports, or issue per-MR reads.
                String filter=ids.stream().map(p->"&iids[]="+p.mr()).collect(Collectors.joining());
                var merges=sync.git.optional(token,root+"/merge_requests?scope=all&state=all&per_page=50"+filter);
                if(!merges.isArray()) {
                    sync.unavailable(project,account,link.id,link.generation,link.primary);
                    continue;
                }
                for(var merge:merges) {
                    if(ids.stream().noneMatch(p->p.matches(merge))) continue;
                    sources.add(new Source(repo.path(),merge.path("iid").asInt(),merge.path("sha").textValue(),
                        merge.path("updated_at").textValue(),accessKey(project,account,link)));
                    used.add(link);
                    if(!merge.path("sha").asText("").isBlank()) {
                        String status=merge.path("detailed_merge_status").asText();
                        conflict|=merge.path("has_conflicts").asBoolean() || "conflict".equals(status);
                        checking|=Set.of("checking","preparing","ci_still_running").contains(status);
                        draft|=merge.path("draft").asBoolean();
                    }
                }
            } catch(GitLab.InvalidCredential revoked) {
                // Project tokens have no personal lease that can invalidate other devices.
                sync.unavailable(project,account,link.id,link.generation,link.primary);
            } catch(ResponseStatusException e) {
                if(e.getStatusCode()==CONFLICT) throw e;
                // A failed source cannot invalidate independently readable local facts.
            }
        }
        if(!used.isEmpty()) {
            if(!selection(project,task).equals(picks) || !authorization.equals(sync.personal.readVersion(account)))
                throw new ResponseStatusException(CONFLICT);
            if(!links(project,account).containsAll(used)) {
                // A background sync can advance the repository generation mid-read.
                // Discard that result. Re-read once only for unchanged, healthy connections.
                if(!allowRefresh) throw new ResponseStatusException(CONFLICT);
                requireSources(project,account,sources.stream().map(Source::accessKey).distinct().toList());
                return read(project,task,account,picks,authorization,false);
            }
        }
        // This subset never claims to establish the full report or disclose hidden counts.
        var available=new Evidence("partial",sources);
        if(conflict) return new Findings(available,"可见的合并请求存在冲突","解决冲突后重新核对提交版本");
        if(draft) return new Findings(available,"可见的合并请求仍是草稿","待草稿就绪后核对交付依据");
        if(checking) return new Findings(new Evidence("pending",sources),"可见的合并请求仍在检查中","稍后刷新摘要核对检查结果");
        if(sources.isEmpty()) return new Findings(new Evidence("unknown",sources),"暂无可独立核实的合并请求","请核对个人授权与项目连接");
        return new Findings(available,"已核实部分来源，完整交付结论待核对","前往项目资料与交付查看完整报告");
    }
}
