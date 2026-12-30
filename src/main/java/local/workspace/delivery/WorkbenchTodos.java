package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import java.time.*;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@RequestMapping("/api/workbench/todos")
@ConditionalOnProperty(name="delivery.jdbc-url")
class WorkbenchTodos {
    private final DeliveryDatabase data;
    private final PrivateProjects projects;
    private final RepositorySync sync;
    private final DeliveryTasks reports;
    private static final ZoneId ZONE=ZoneId.of("Asia/Shanghai");
    private final TodoVerifications verifications;

    WorkbenchTodos(DeliveryDatabase data,PrivateProjects projects,RepositorySync sync,DeliveryTasks reports,TodoVerifications verifications) {
        this.verifications=verifications;
        this.reports=reports;
        this.data=data;
        this.projects=projects;
        this.sync=sync;
    }

    record Plan(String assignee,String due,Integer version,Integer term) {}
    record Item(String project,String task,String account,String role,String due,String priority,
                String reason,boolean today,boolean overdue,boolean pending,boolean closed,boolean unassigned,
                String status,int cycle,String at,Plan plan,Instant deadline) {
        String key() { return task+"/"+role+"/"+cycle; }
    }
    record Page(String asOf,String zone,String coverage,String factsRevision,int count,List<Item> items,String nextCursor,String verification) {}

    @PostMapping("/{project}/{task}")
    Map<String,Integer> assign(@PathVariable String project,@PathVariable String task,@RequestBody Plan input,
                               HttpServletRequest request) {
        String account=Accounts.current(request);
        projects.require(project,account);
        String due=input.due==null || input.due.isBlank()?null:input.due.strip();
        try {
            if(due!=null && due.length()>64) throw new ResponseStatusException(BAD_REQUEST);
            TodoPriority.rank(due,"duty",false,Instant.now(),ZONE);
        } catch(DateTimeException e) {throw new ResponseStatusException(BAD_REQUEST);}
        String tester=input.assignee==null || input.assignee.isBlank()?null:input.assignee.strip();
        return data.tx.execute(tx->{
            var db=data.db;
            db.queryForObject("select id from delivery_project where id=? for update",String.class,project);
            var membership=projects.require(project,account);
            record Source(String owner,int term,boolean ongoing) {}
            var source=db.query("""
                select owner_account,responsibility_version,
                  draft_version is null and completed=false and cancellation_reason is null
                from delivery_task where project=? and id=? for update
                """,(r,i)->new Source(r.getString(1),r.getInt(2),r.getBoolean(3)),project,task)
                .stream().findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
            if(!account.equals(source.owner) && !account.equals(membership.creator())) throw new ResponseStatusException(FORBIDDEN);
            if(!source.ongoing || !Objects.equals(input.term,source.term) || input.version==null)
                throw new ResponseStatusException(CONFLICT);
            if(tester!=null && db.queryForList("""
                select account from delivery_member where project=? and account=? and accepted=true
                """,String.class,project,tester).isEmpty()) throw new ResponseStatusException(BAD_REQUEST);
            db.update("insert into delivery_duty(task) values(?) on conflict do nothing",task);
            if(db.update("""
                update delivery_duty set assignee=?,due_at=?,plan_version=plan_version+1 where task=? and plan_version=?
                """,tester,due,task,input.version)!=1) throw new ResponseStatusException(CONFLICT);
            db.update("""
                update delivery_duty_cycle set assignee=?,due_at=? where task=? and (not resolved or not evidence_needed) and
                  cycle=(select max(cycle) from delivery_duty_cycle where task=?)
                """,tester,due,task,task);
            return Map.of("version",input.version+1);
        });
    }

    enum Filter { all, today, overdue, pending, completed }
    @GetMapping
    Page list(@RequestParam(defaultValue="all") Filter filter,@RequestParam(required=false) String project,
              @RequestParam(defaultValue="all") String source,@RequestParam(defaultValue="all") String priority,
              @RequestParam(required=false) String cursor,HttpServletRequest request) {
        return page(filter,project,source,priority,cursor,request,null);
    }

    // Only an explicitly opened duty may project a report and establish a new proof.
    @GetMapping("/{project}/{task}")
    Page detail(@PathVariable String project,@PathVariable String task,
                @RequestParam(required=false) String cursor,HttpServletRequest request) {
        return page(Filter.all,project,"confirm","all",cursor,request,task);
    }

    private Page page(Filter filter,String project,String source,String priority,String cursor,
                      HttpServletRequest request,String selected) {
        String account=Accounts.current(request);
        if(project!=null) projects.require(project,account);
        if(!Set.of("all","confirm","evidence").contains(source) || !priority.matches("all|P[0-3]"))
            throw new ResponseStatusException(BAD_REQUEST);
        var now=Instant.now();
        String login=(String)request.getSession(false).getAttribute("generation");
        var key=selected==null?null:new TodoVerifications.Key(account,project,selected);
        var attempt=key==null?null:verifications.begin(key,login);
        var before=DutyCycles.authorized(data,sync,account);
        Set<String> checked=selected==null?Set.of():verifiedCycles(project,selected,account,attempt);
        Map<TodoVerifications.Key,TodoVerifications.Check> proofs=
            selected==null && filter!=Filter.completed && !source.equals("evidence")
                ?verifications.readable(account,login,project,before,sync):Map.of();
        // An offline source can mark itself unhealthy during verification. Use the resulting
        // local permissions and check them again after projecting the page.
        var access=DutyCycles.authorized(data,sync,account);
        var used=new HashMap<TodoVerifications.Key,TodoVerifications.Check>();
        var items=new ArrayList<Item>();
        data.db.query("""
            select t.project,t.id,p.creator,t.owner_account,t.responsibility_version,t.completed,t.cancellation_reason is not null,
              d.assignee,d.due_at,coalesce(d.plan_version,0),c.cycle,c.checked_by,c.access_key,c.action,c.evidence_needed,
              c.resolved,c.checked_at,c.owner_account,c.assignee,c.due_at,
              max(c.cycle) over(partition by t.id),o.account is null,a.account is null,
              (select e.occurred from delivery_task_event e where e.task=t.id order by seq desc limit 1),c.source_ids,c.fingerprint
            from delivery_task t join delivery_project p on p.id=t.project
            join delivery_member m on m.project=t.project and m.accepted=true and m.account=?
            left join delivery_duty d on d.task=t.id left join delivery_duty_cycle c on c.task=t.id
            left join delivery_member o on o.project=t.project and o.account=t.owner_account and o.accepted=true
            left join delivery_member a on a.project=t.project and a.account=d.assignee and a.accepted=true
            where t.draft_version is null and (?='' or t.project=?) and (?='' or t.id=?)
            """,r->{
                String space=r.getString(1),task=r.getString(2);
                boolean admin=account.equals(r.getString(3));
                boolean past=r.getInt(11)<r.getInt(21);
                // Assigned duties have a local lifecycle. Never derive an assignee's evidence verdict from it.
                boolean terminal=r.getBoolean(6) || r.getBoolean(7);
                boolean closed=past || terminal;
                String owner=r.getString(past?18:4),tester=r.getString(past?19:8),due=r.getString(past?20:9);
                boolean mine=account.equals(owner);
                boolean visible=false;
                String ids=r.getString(25);
                if(mine && account.equals(r.getString(12)) && r.getString(13).equals(access.binding(space,ids))) {
                    String stamp=r.getString(17)+"/"+r.getString(26)+"/"+r.getString(14);
                    String generation=access.generation(space,ids);
                    var version=new TodoVerifications.Version(r.getInt(5),r.getInt(11),stamp,r.getString(13),ids,generation);
                    if(selected!=null) {
                        visible=checked.contains(stamp) && r.getString(13).equals(before.binding(space,ids));
                        if(visible && !closed && generation!=null && generation.equals(before.generation(space,ids)))
                            attempt.stage(version);
                    } else if(!closed && generation!=null) {
                        var subject=new TodoVerifications.Key(account,space,task);
                        var proof=proofs.get(subject);
                        if(proof!=null && proof.matches(version)) {
                            used.put(subject,proof);
                            visible=true;
                        }
                    }
                }
                String at=visible?r.getString(17):r.getString(24);
                String action=visible && mine?r.getString(14):"unknown";
                int cycle=visible?r.getInt(11):0;
                String state=past?"旧版本已归档":r.getBoolean(7)?"已取消":terminal?"已完成":
                    switch(action) {
                        case "confirm" -> "待正式确认";
                        case "blocked" -> "待补齐核对依据";
                        case "failure" -> "测试失败";
                        case "conflict" -> "证据冲突";
                        default -> "证据状态未知，请打开报告核实";
                    };
                Plan plan=!closed && (admin || mine)?new Plan(tester,due,r.getInt(10),r.getInt(5)):null;
                boolean vacant=!closed && admin && r.getBoolean(22);
                if((mine && (!past || visible)) || vacant)
                    items.add(item(space,task,owner,"confirm",due,action,closed,vacant,state,cycle,at,plan,now));
                // Once supplied, this duty belongs to its original tester. The plan may already describe the next cycle.
                boolean supplied=r.getBoolean(16) && r.getBoolean(15);
                if(supplied) {
                    tester=r.getString(19);
                    due=r.getString(20);
                }
                boolean openSlot=!closed && !supplied && admin && r.getBoolean(23);
                boolean needs=r.getBoolean(15) || r.getInt(11)==0 && tester!=null;
                if(needs && (account.equals(tester) || openSlot)) {
                    String dutyStatus=closed?state:supplied?"补证职责已结束":"核对测试和运行版本";
                    items.add(item(space,task,tester,"evidence",due,"duty",closed || supplied,openSlot,
                        dutyStatus,r.getInt(11),at,supplied?null:plan,now));
                }
            },account,Objects.toString(project,""),Objects.toString(project,""),
              Objects.toString(selected,""),Objects.toString(selected,""));
        var latest=DutyCycles.authorized(data,sync,account);
        if(!Accounts.current(request).equals(account) || !access.bindings().equals(latest.bindings()))
            throw new ResponseStatusException(CONFLICT);
        var joined=data.db.queryForList("select project from delivery_member where account=? and accepted=true",String.class,account);
        if(items.stream().anyMatch(i->!joined.contains(i.project))) throw new ResponseStatusException(CONFLICT);
        boolean partial=items.stream().anyMatch(i->i.cycle==0 || (!i.closed && i.role.equals("evidence")));
        items.removeIf(i->!source.equals("all") && !source.equals(i.role)
            || !priority.equals("all") && !priority.equals(i.priority) || !switch(filter) {
                case all -> true;
                case today -> i.today;
                case overdue -> i.overdue;
                case completed -> i.closed;
                case pending -> i.pending;
            });
        items.sort(Comparator.comparing(Item::closed).thenComparing(Item::priority)
            .thenComparing(Item::deadline,Comparator.nullsLast(Comparator.naturalOrder())).thenComparing(Item::key));
        String revision=EvidenceSearch.digest(sync.encode(Arrays.asList(account,request.getSession().getAttribute("generation"),
            project,selected,filter,source,priority,items)));
        int start=0;
        if(cursor!=null) {
            if(!cursor.matches("[1-9][0-9]{0,7}[.][0-9a-f]{64}")) throw new ResponseStatusException(BAD_REQUEST);
            start=Integer.parseInt(cursor.split("[.]")[0]);
            if(start>=items.size() || !cursor.equals(token(start,revision))) throw new ResponseStatusException(CONFLICT);
        }
        int end=Math.min(items.size(),start+30);
        if(attempt!=null) verifications.finish(key,attempt,latest);
        else verifications.requireCurrent(used,latest);
        return new Page(now.toString(),ZONE.getId(),partial?"partial":"complete",revision,items.size(),
            items.subList(start,end),end<items.size()?token(end,revision):null,
            attempt==null?null:attempt.revision);
    }
    private Set<String> verifiedCycles(String project,String task,String account,TodoVerifications.Check attempt) {
        if(data.db.queryForList("""
            select 1 from delivery_task t join delivery_duty_cycle c on c.task=t.id
            where t.project=? and t.id=? and t.draft_version is null and c.checked_by=? and c.access_key<>''
              and (t.owner_account=? or c.owner_account=?) limit 1
            """,Integer.class,project,task,account,account,account).isEmpty()) return Set.of();
        try(var reads=sync.git.beginTodos()) {
            var stamps=new HashSet<String>();
            var visible=reports.visibleChecks(project,task,account);
            if(visible.isEmpty()) return Set.of();
            attempt.bind(project,visible.get(),reads);
            for(var snapshot:visible.get().snapshots()) if(snapshot.fullyVisible())
                stamps.add(snapshot.at()+"/"+DutyCycles.fingerprint(sync,snapshot)+"/"+DutyCycles.action(snapshot));
            return stamps;
        } catch(GitLab.BudgetExceeded limit) {
            return Set.of();
        }
    }
    private static String token(int offset,String revision) {
        return offset+"."+EvidenceSearch.digest(revision+"/"+offset);
    }
    private Item item(String project,String task,String account,String role,String due,String action,boolean closed,
                      boolean vacant,String status,int cycle,String at,Plan plan,Instant now) {
        var rank=TodoPriority.rank(due,vacant?"duty":action,closed,now,ZONE);
        return new Item(project,task,account,role,due,rank.level(),rank.reason(),rank.today(),rank.overdue(),
            !closed && !vacant && action.equals("confirm"),closed,vacant,status,cycle,at,plan,rank.deadline());
    }
}
