package local.workspace.delivery;

import com.fasterxml.jackson.databind.JsonNode;
import java.time.*;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class GitLabTodos {
    private final DeliveryDatabase data;
    private final GitLab git;

    private final GitLabTodoEvents events;

    private final NotificationEvents notices;
    GitLabTodos(DeliveryDatabase data,GitLab git,GitLabTodoEvents events,NotificationEvents notices) {
        this.notices=notices;
        this.events=events;
        this.data=data;
        this.git=git;
    }

    record Link(String repository,int iid,String title,String url) {}

    private static final String ACCESS="""
        from delivery_repository_sync s
        join delivery_project p on p.id=s.project and p.gitlab_host=s.instance
        join delivery_repository r on r.project=s.project and r.instance=s.instance
          and r.repository_id=s.repository_id and r.attached
        join delivery_member m on m.project=s.project and m.account=s.account and m.accepted
        join delivery_connection c on c.project=s.project and c.account=s.account and not c.paused
        left join delivery_gitlab_binding b on b.account=s.account and b.instance=s.instance
          and (b.expires_at is null or b.expires_at>?)
        """;
    private static final String IDENTITY="""
        case when not c.oauth and s.repository_id=p.repository_id then c.legacy_user_id else b.user_id end
        """;

    List<JsonNode> pending(RepositorySync.Access access,List<JsonNode> heads) {
        if(heads.stream().noneMatch(h->"opened".equals(h.path("state").asText()))) return List.of();
        try { return git.pendingMerges(access.token()); }
        catch(GitLab.InvalidCredential revoked) { throw revoked; }
        catch(org.springframework.web.server.ResponseStatusException unavailable) { return null; }
    }

    // Called under the sync generation lock. Match the exact lease used to read this snapshot.
    private Scope scope(String project,String account,RepositorySync.Access access) {
        var lease=access.token().lease();
        Long user=data.db.query("select "+IDENTITY+ACCESS+"""
            where s.account=? and s.project=? and s.instance=? and s.repository_id=? and
              ((? and b.credential=?) or (not ? and not c.oauth and s.repository_id=p.repository_id))
            """,(r,i)->r.getObject(1,Long.class),Instant.now().getEpochSecond(),account,project,git.host,access.id(),
            lease!=null,lease==null?"":lease.credential(),lease!=null).stream().filter(Objects::nonNull).findFirst().orElse(null);
        return user==null?null:new Scope(project,account,access.id(),user);
    }

    void issue(String project,String account,RepositorySync.Access access,int iid,JsonNode body) {
        var scope=scope(project,account,access);
        if(scope==null) return;
        if(number(body.path("iid"))!=iid) body=com.fasterxml.jackson.databind.node.MissingNode.getInstance();
        observe(scope,"issue","issue",iid,body,assigned(body.path("assignees"),scope.user));
    }

    void record(String project,String account,RepositorySync.Access access,List<JsonNode> details,
                List<JsonNode> heads,List<JsonNode> pending,Integer changedMr) {
        var scope=scope(project,account,access);
        if(scope==null) return;
        long user=scope.user;
        if(details!=null) recordIssues(scope,details);
        var seen=new HashSet<Integer>();
        for(var head:heads) {
            int iid=number(head.path("iid"));
            if(iid<1 || !seen.add(iid) || (changedMr!=null && changedMr!=iid)) continue;
            Boolean reviewer=assigned(head.path("reviewers"),user);
            long author=id(head.path("author").path("id"));
            Boolean owner=author>0?author==user:null;
            observe(scope,"mr","review",iid,head,requested(scope,head,reviewer,pending,
                Set.of("review_requested","approval_required")));
            observe(scope,"mr","follow",iid,head,requested(scope,head,owner,pending,
                Set.of("review_changes_requested","build_failed","unmergeable","merge_train_removed")));
        }
        if(changedMr==null) hideMissing(scope,"mr",seen);
        else if(!seen.contains(changedMr)) data.db.update("""
            update workbench_gitlab_source set known=false
            where project=? and account=? and instance=? and repository_id=? and user_id=? and kind='mr' and iid=?
            """,project,account,git.host,access.id(),user,changedMr);
    }

    private Boolean requested(Scope scope,JsonNode head,Boolean eligible,List<JsonNode> pending,Set<String> actions) {
        if(!Boolean.TRUE.equals(eligible)) return eligible;
        if(pending==null || id(head.path("id"))<=0 || id(head.path("target_project_id"))!=scope.repository) return null;
        for(var todo:pending) {
            var target=todo.path("target");
            if(!"MergeRequest".equals(todo.path("target_type").asText())
                || id(todo.path("project").path("id"))!=scope.repository
                || id(target.path("project_id"))!=scope.repository
                || id(target.path("id"))!=id(head.path("id"))
                || number(target.path("iid"))!=number(head.path("iid"))) continue;
            if(!todo.hasNonNull("action_name") || !todo.hasNonNull("state")) return null;
            if("pending".equals(todo.path("state").asText()) && actions.contains(todo.path("action_name").asText()))
                return true;
        }
        return false;
    }

    private void recordIssues(Scope scope,List<JsonNode> details) {
        var seen=new HashSet<Integer>();
        for(var issue:details) {
            int iid=number(issue.path("iid"));
            if(iid<1 || !seen.add(iid)) continue;
            Boolean mine=assigned(issue.path("assignees"),scope.user);
            observe(scope,"issue","issue",iid,issue,mine);
        }
        hideMissing(scope,"issue",seen);
    }

    private record Scope(String project,String account,long repository,long user) {}
    private record Last(String id,String at,boolean known,int cycle,boolean closed) {}

    private static int number(JsonNode n) {
        return n.isIntegralNumber() && n.canConvertToInt()?n.intValue():0;
    }
    private static long id(JsonNode n) {
        return n.isIntegralNumber() && n.canConvertToLong()?n.longValue():0;
    }
    private static Boolean assigned(JsonNode users,long user) {
        if(!users.isArray()) return null;
        boolean unknown=false;
        for(var member:users) {
            long value=id(member.path("id"));
            if(value==user) return true;
            if(value<=0) unknown=true;
        }
        return unknown?null:Boolean.FALSE;
    }

    // Losing an object from a full listing cannot prove that its duty ended.
    private void hideMissing(Scope scope,String kind,Set<Integer> seen) {
        var missing=new ArrayList<Object[]>();
        data.db.query("""
            select source_id,iid from workbench_gitlab_source
            where project=? and account=? and instance=? and repository_id=? and user_id=? and kind=? and (known or issue_title is not null)
            """,r->{ if(!seen.contains(r.getInt(2))) missing.add(new Object[]{r.getString(1)}); },
            scope.project,scope.account,git.host,scope.repository,scope.user,kind);
        if(!missing.isEmpty()) data.db.batchUpdate("update workbench_gitlab_source set known=false,issue_title=null where source_id=?",missing);
    }

    private void observe(Scope scope,String kind,String role,int iid,JsonNode body,Boolean mine) {
        var last=data.db.query("""
            select t.source_id,t.updated_at,t.known,h.cycle,h.closed
            from workbench_gitlab_source t left join workbench_gitlab_cycle h on h.source_id=t.source_id
            where t.project=? and t.account=? and t.instance=? and t.repository_id=? and t.user_id=?
              and t.kind=? and t.iid=? and t.role=? order by h.cycle desc limit 1
            """,(r,i)->new Last(r.getString(1),r.getString(2),r.getBoolean(3),r.getInt(4),r.getBoolean(5)),
            scope.project,scope.account,git.host,scope.repository,scope.user,kind,iid,role).stream().findFirst().orElse(null);
        if(last==null) {
            last=new Last(UUID.randomUUID().toString(),null,false,0,false);
            data.db.update("""
                insert into workbench_gitlab_source(source_id,project,account,instance,repository_id,user_id,kind,iid,role)
                values(?,?,?,?,?,?,?,?,?)
                """,last.id,scope.project,scope.account,git.host,scope.repository,scope.user,kind,iid,role);
        }
        Instant updated;
        try { updated=Instant.parse(body.path("updated_at").asText()); }
        catch(DateTimeException missing) { updated=null; }
        if(id(body.path("project_id"))!=scope.repository) updated=null;
        Boolean active=switch(body.path("state").asText()) {
            case "opened" -> mine;
            case "closed","merged" -> Boolean.FALSE;
            default -> null;
        };
        Instant previous=last.at==null?null:Instant.parse(last.at);
        if(updated!=null && previous!=null && previous.isAfter(updated)) return;
        if(kind.equals("issue")) {
            String title=updated==null?null:body.path("title").asText("");
            data.db.update("update workbench_gitlab_source set issue_title=? where source_id=?",title,last.id);
            if(updated!=null && !updated.equals(previous)
                && !(Boolean.TRUE.equals(active) && (last.cycle==0 || last.closed)))
                notices.issue(scope.project,scope.account,last.id,updated.toString());
        }
        boolean known=active!=null && updated!=null;
        if(known && last.known && updated.equals(previous)
            && ("issue".equals(kind) || active==(last.cycle>0 && !last.closed))) return;
        String at=updated==null?last.at:updated.toString();
        data.db.update("update workbench_gitlab_source set known=?,updated_at=? where source_id=?",known,at,last.id);
        if(!known) return;
        String title=body.path("title").asText("");
        String due=body.path("due_date").textValue();
        if(due!=null) {
            try { LocalDate.parse(due); }
            catch(DateTimeException invalid) { due=null; }
        }
        boolean start=last.cycle==0 || last.closed;
        if(start && !active) return;
        String event=UUID.randomUUID().toString();
        int cycle=start?last.cycle+1:last.cycle;
        if(start) data.db.update("""
            insert into workbench_gitlab_cycle(source_id,cycle,title,due_at,updated_at,closed,event_id)
            values(?,?,?,?,?,false,?)
            """,last.id,cycle,title,due,at,event);
        else data.db.update("""
            update workbench_gitlab_cycle set title=?,due_at=?,updated_at=?,closed=?,event_id=?,published=false
            where source_id=? and cycle=?
            """,title,due,at,!active,event,last.id,cycle);
        events.changed(last.id,cycle,event);
        if(start) notices.gitlab(scope.project,scope.account,last.id,cycle,role);
    }

    // Issue visibility is independent of assignment. Use the same live membership and binding as duties.
    record Issue(String project,String id,Link link) {}
    List<Issue> readableIssues(String account) {
        return data.db.query("""
            select t.project,t.source_id,r.path,t.iid,t.issue_title
            """+ACCESS+"""
            join workbench_gitlab_source t on t.project=s.project and t.account=s.account
              and t.instance=s.instance and t.repository_id=s.repository_id
            where s.healthy and s.account=? and s.instance=? and t.kind='issue' and t.issue_title is not null
              and t.user_id=
            """+IDENTITY+" order by t.project,r.path,t.iid",(r,i)->{
                String path=r.getString(3);
                int iid=r.getInt(4);
                return new Issue(r.getString(1),r.getString(2),new Link(path,iid,r.getString(5),git.host+"/"+path+"/-/issues/"+iid));
            },Instant.now().getEpochSecond(),account,git.host);
    }

    boolean append(List<WorkbenchTodos.Item> items,String account,String project,Instant now,ZoneId zone) {
        boolean[] partial={false};
        data.db.query("""
            select t.project,t.source_id,t.role,t.iid,r.path,h.cycle,h.title,h.due_at,h.updated_at,h.closed,t.known,h.published
            """+ACCESS+"""
            join workbench_gitlab_source t on t.project=s.project and t.account=s.account
              and t.instance=s.instance and t.repository_id=s.repository_id
            left join workbench_gitlab_cycle h on h.source_id=t.source_id
            where s.healthy and s.account=? and s.instance=? and (?='' or s.project=?) and t.user_id=
            """+IDENTITY,r->{
                if(!r.getBoolean(11) || r.getInt(6)>0 && !r.getBoolean(12)) { partial[0]=true; return; }
                if(r.getInt(6)==0) return;
                String role=r.getString(3),path=r.getString(5),due=r.getString(8);
                int iid=r.getInt(4);
                boolean closed=r.getBoolean(10);
                var rank=TodoPriority.rank(due,role,closed,now,zone);
                String route=role.equals("issue")?"issues":"merge_requests";
                var link=new Link(path,iid,r.getString(7),git.host+"/"+path+"/-/"+route+"/"+iid);
                String status=switch(role) {
                    case "review" -> "待我审阅";
                    case "follow" -> "待我处理";
                    default -> "指派给我";
                };
                items.add(new WorkbenchTodos.Item(r.getString(1),r.getString(2),account,role,due,
                    rank.level(),rank.reason(),rank.today(),rank.overdue(),false,closed,false,
                    closed?"职责已结束":status,r.getInt(6),r.getString(9),null,rank.deadline(),link,null));
            },now.getEpochSecond(),account,git.host,Objects.toString(project,""),Objects.toString(project,""));
        return partial[0];
    }
}
