package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@RequestMapping("/api/workbench/follows")
@ConditionalOnProperty(name="delivery.jdbc-url")
class Follows {
    private final DeliveryDatabase data;
    private final PrivateProjects projects;
    private final RepositorySync sync;

    private final GitLabTodos gitlab;
    Follows(DeliveryDatabase data,PrivateProjects projects,RepositorySync sync,GitLabTodos gitlab) {
        this.gitlab=gitlab;
        this.data=data;
        this.projects=projects;
        this.sync=sync;
    }

    record Target(String kind,String id,int version) {}
    record Option(String project,String kind,String id,String title,int version,boolean following) {}
    record Edit(String project,String kind,String id,Boolean following) {}

    private List<Option> options(String account) {
        var selected=new HashSet<>(data.db.query("""
            select project,kind,source_id from workbench_follow where account=?
            """,(r,i)->r.getString(1)+"/"+r.getString(2)+"/"+r.getString(3),account));
        var rows=data.db.query("""
            select s.project,s.kind,s.id,s.title,s.version from (
                select p.id as project,'project' as kind,p.id,p.name as title,0 as version from delivery_project p
                union all
                select t.project,'task',t.id,'交付任务 · ' || substring(t.id,1,8),0
                from delivery_task t where t.draft_version is null
                union all
                select d.project,'document',d.id,v.filename,v.number from delivery_document d
                join delivery_document_version v on v.document=d.id
                where v.number=(select max(w.number) from delivery_document_version w
                    where w.document=d.id and not w.withdrawn and w.published<=current_timestamp)
            ) s join delivery_member m on m.project=s.project and m.accepted and m.account=?
            order by s.project,s.kind,s.title,s.id
            """,(r,i)->new Option(r.getString(1),r.getString(2),r.getString(3),r.getString(4),r.getInt(5),
                selected.contains(r.getString(1)+"/"+r.getString(2)+"/"+r.getString(3))),account);
        for(var issue:gitlab.readableIssues(account)) {
            var link=issue.link();
            rows.add(new Option(issue.project(),"issue",issue.id(),link.repository()+" #"+link.iid()+" · "+link.title(),
                0,selected.contains(issue.project()+"/issue/"+issue.id())));
        }
        return rows;
    }

    @GetMapping
    List<Option> list(HttpServletRequest request) {
        return options(Accounts.current(request));
    }

    @PostMapping
    Map<String,Boolean> edit(@RequestBody Edit input,HttpServletRequest request) {
        String account=Accounts.current(request);
        if(input.project==null || input.kind==null || input.id==null || input.following==null)
            throw new ResponseStatusException(BAD_REQUEST);
        return data.tx.execute(tx->{
            if(data.db.queryForList("select id from delivery_project where id=? for update",
                String.class,input.project).isEmpty()) throw new ResponseStatusException(NOT_FOUND);
            projects.require(input.project,account);
            if(options(account).stream().noneMatch(o->o.project.equals(input.project)
                && o.kind.equals(input.kind) && o.id.equals(input.id))) throw new ResponseStatusException(NOT_FOUND);
            if(input.following) {
                data.db.update("""
                    insert into workbench_follow(account,project,kind,source_id) values(?,?,?,?) on conflict do nothing
                    """,account,input.project,input.kind,input.id);
            } else {
                data.db.update("""
                    delete from workbench_follow where account=? and project=? and kind=? and source_id=?
                    """,account,input.project,input.kind,input.id);
                // A broader project subscription and a direct watch can both cover the same event.
                data.db.update("""
                    delete from workbench_notice n where n.account=? and n.project=? and n.kind='watch'
                    and not exists (select 1 from workbench_follow f where f.project=n.project and f.account=n.account
                        and (f.kind='project' or (f.kind=n.action and f.source_id=n.source_id)))
                    """,account,input.project);
            }
            GitLabReadGuard.requireCurrent(request,sync.personal,account);
            return Map.of("following",input.following);
        });
    }
}
