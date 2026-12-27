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

    WorkbenchTodos(DeliveryDatabase data,PrivateProjects projects,RepositorySync sync,DeliveryTasks reports) {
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
    record Page(String asOf,String zone,String coverage,String factsRevision,int count,List<Item> items,String nextCursor) {}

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
        String account=Accounts.current(request);
        if(project!=null) projects.require(project,account);
        if(!Set.of("all","confirm","evidence").contains(source) || !priority.matches("all|P[0-3]"))
            throw new ResponseStatusException(BAD_REQUEST);
        var now=Instant.now();
        var checks=checks(account,project,filter,source,now);
        var checked=checks.outcomes;
        var access=DutyCycles.authorized(data,sync,account);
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
            where t.draft_version is null and (?='' or t.project=?)
            """,r->{
                String space=r.getString(1),task=r.getString(2);
                boolean admin=account.equals(r.getString(3));
                boolean past=r.getInt(11)<r.getInt(21);
                boolean visible=account.equals(r.getString(12))
                    && checked.getOrDefault(task,Set.of()).contains(r.getString(17)+"/"+r.getString(26)+"/"+r.getString(14))
                    && r.getString(13).equals(DutyCycles.access(access.get(space),r.getString(25)));
                // Assigned duties have a local lifecycle. Never derive an assignee's evidence verdict from it.
                boolean terminal=r.getBoolean(6) || r.getBoolean(7);
                boolean closed=past || terminal;
                String owner=r.getString(past?18:4),tester=r.getString(past?19:8),due=r.getString(past?20:9);
                boolean mine=account.equals(owner);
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
            },account,Objects.toString(project,""),Objects.toString(project,""));
        if(!Accounts.current(request).equals(account) || !access.equals(DutyCycles.authorized(data,sync,account)))
            throw new ResponseStatusException(CONFLICT);
        var joined=data.db.queryForList("select project from delivery_member where account=? and accepted=true",String.class,account);
        if(items.stream().anyMatch(i->!joined.contains(i.project))) throw new ResponseStatusException(CONFLICT);
        boolean partial=checks.exhausted || items.stream().anyMatch(i->!i.closed && (i.cycle==0 || i.role.equals("evidence")));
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
            project,filter,source,priority,items)));
        int start=0;
        if(cursor!=null) {
            if(!cursor.matches("[1-9][0-9]{0,7}[.][0-9a-f]{64}")) throw new ResponseStatusException(BAD_REQUEST);
            start=Integer.parseInt(cursor.split("[.]")[0]);
            if(start>=items.size() || !cursor.equals(token(start,revision))) throw new ResponseStatusException(CONFLICT);
        }
        int end=Math.min(items.size(),start+30);
        return new Page(now.toString(),ZONE.getId(),partial?"partial":"complete",revision,items.size(),
            items.subList(start,end),end<items.size()?token(end,revision):null);
    }
    // Priority depends on current evidence across the whole list. Filter local responsibilities
    // first, then verify distinct sources within a single budget before sorting and slicing.
    private record Checks(Map<String,Set<String>> outcomes,boolean exhausted) {}
    private Checks checks(String account,String project,Filter filter,String source,Instant now) {
        var checked=new HashMap<String,Set<String>>();
        if(source.equals("evidence")) return new Checks(checked,false);
        var candidates=data.db.queryForList("""
            select t.project,t.id,t.completed,t.cancellation_reason,d.due_at,c.due_at as past_due,
              t.owner_account,c.owner_account as past_owner,c.cycle,
              (select max(last_cycle.cycle) from delivery_duty_cycle last_cycle where last_cycle.task=t.id) as latest
            from delivery_task t join delivery_member m on m.project=t.project
            left join delivery_duty d on d.task=t.id
            join delivery_duty_cycle c on c.task=t.id where m.accepted=true and m.account=?
              and t.draft_version is null and (t.owner_account=? or c.owner_account=?)
              and c.checked_by=? and c.access_key<>'' and (?='' or t.project=?)
            order by t.project,t.id,c.cycle desc
            """,account,account,account,account,Objects.toString(project,""),Objects.toString(project,""));
        try(var reads=sync.git.beginTodos()) {
            for(var row:candidates) {
                String task=(String)row.get("id");
                boolean past=!row.get("cycle").equals(row.get("latest"));
                if(checked.containsKey(task) || !account.equals(row.get(past?"past_owner":"owner_account"))) continue;
                boolean closed=past || (boolean)row.get("completed") || row.get("cancellation_reason")!=null;
                var rank=TodoPriority.rank((String)row.get(past?"past_due":"due_at"),"duty",closed,now,ZONE);
                if(filter==Filter.completed && !closed || filter==Filter.pending && closed ||
                   filter==Filter.today && !rank.today() || filter==Filter.overdue && !rank.overdue()) continue;
                var stamps=new HashSet<String>();
                for(var snapshot:reports.visibleChecks((String)row.get("project"),task,account))
                    stamps.add(snapshot.at()+"/"+DutyCycles.fingerprint(sync,snapshot)+"/"+DutyCycles.action(snapshot));
                checked.put(task,stamps);
            }
        } catch(GitLab.BudgetExceeded limit) {
            // A slow project cannot erase already verified failures. The cursor binds the resulting order.
            return new Checks(checked,true);
        }
        return new Checks(checked,false);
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
