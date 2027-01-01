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
    static final ZoneId ZONE=ZoneId.of("Asia/Shanghai");

    private final BriefCache briefs;
    private final GitLabTodos gitlab;
    private final PersonalTodos personal;
    private final NotificationEvents notices;
    WorkbenchTodos(DeliveryDatabase data,PrivateProjects projects,RepositorySync sync,BriefCache briefs,
                   GitLabTodos gitlab,PersonalTodos personal,NotificationEvents notices) {
        this.personal=personal;
        this.notices=notices;
        this.gitlab=gitlab;
        this.briefs=briefs;
        this.data=data;
        this.projects=projects;
        this.sync=sync;
    }

    record Plan(String assignee,String due,Integer version,Integer term) {}
    record Item(String project,String task,String account,String role,String due,String priority,
                String reason,boolean today,boolean overdue,boolean pending,boolean closed,boolean unassigned,
                String status,int cycle,String at,Plan plan,Instant deadline,GitLabTodos.Link gitlab,PersonalTodos.Detail personal) {
        String source() { return role.equals("review") || role.equals("follow")?"mr":role; }
        String key() { return task+"/"+role+"/"+cycle; }
    }
    record Page(String asOf,String zone,String coverage,String factsRevision,int count,List<Item> items,List<String> pins,String nextCursor) {}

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
            var before=db.queryForObject("select assignee,due_at from delivery_duty where task=?",
                (r,i)->new Plan(r.getString(1),r.getString(2),input.version,input.term),task);
            if(db.update("""
                update delivery_duty set assignee=?,due_at=?,plan_version=plan_version+1 where task=? and plan_version=?
                """,tester,due,task,input.version)!=1) throw new ResponseStatusException(CONFLICT);
            db.update("""
                update delivery_duty_cycle set assignee=?,due_at=? where task=? and (not resolved or not evidence_needed) and
                  cycle=(select max(cycle) from delivery_duty_cycle where task=?)
                """,tester,due,task,task);
            boolean assigned=!Objects.equals(tester,before.assignee);
            // Match the overview cutoff precision. A rounded timestamp can land in the next microsecond.
            if(tester!=null && (assigned || !Objects.equals(due,before.due))) {
                db.update("""
                    insert into workbench_duty_event(task,plan_version,assignee,occurred,action) values(?,?,?,?,?)
                    """,task,input.version+1,tester,java.sql.Timestamp.from(Instant.now().truncatedTo(java.time.temporal.ChronoUnit.MICROS)),
                        assigned?"指派补证":"调整补证期限");
                notices.assigned(project,task,tester,input.version+1,assigned);
            }
            if(!Objects.equals(due,before.due)) notices.deadline(project,task);
            briefs.changed(project);
            return Map.of("version",input.version+1);
        });
    }

    record Pin(String key, Boolean enabled) {}
    @PostMapping("/pin")
    Pin pin(@RequestBody Pin input, HttpServletRequest request) {
        String account = Accounts.current(request);
        if (input.key == null || input.enabled == null || input.key.length() > 96)
            throw new ResponseStatusException(BAD_REQUEST);
        var visible = visibleItems(account, null, "all", Instant.now(), request);
        if (visible.items.stream().noneMatch(item -> item.key().equals(input.key)))
            throw new ResponseStatusException(NOT_FOUND);
        data.db.update(input.enabled
            ? "insert into workbench_pin(account, item_key) values(?,?) on conflict do nothing"
            : "delete from workbench_pin where account=? and item_key=?", account, input.key);
        return input;
    }

    record Visible(List<Item> items, boolean partial) {}
    private Visible visibleItems(String account, String project, String source, Instant now, HttpServletRequest request) {
        boolean personalOnly="personal".equals(project) || source.equals("personal");
        var items=personalOnly?new ArrayList<Item>():visibleDuties(account,project,now,Projection.TODOS);
        if(!Accounts.current(request).equals(account)) throw new ResponseStatusException(CONFLICT);
        boolean partial=!personalOnly && gitlab.append(items,account,project,now,ZONE) || items.stream().anyMatch(i->!i.closed && (i.cycle==0 || i.role.equals("evidence")));
        if(!QuestionTools.active() && (source.equals("all") || source.equals("personal")))
            personal.append(items,account,project,now);
        return new Visible(items, partial);
    }

    enum Filter { all, today, overdue, pending, completed }
    @GetMapping
    Page list(@RequestParam(defaultValue="all") Filter filter,@RequestParam(required=false) String project,
              @RequestParam(defaultValue="all") String source,@RequestParam(defaultValue="all") String priority,
              @RequestParam(required=false) String cursor,HttpServletRequest request) {
        String account=Accounts.current(request);
        if(project!=null && !project.equals("personal")) projects.require(project,account);
        if(!Set.of("all","confirm","evidence","issue","mr","personal").contains(source) || !priority.matches("all|P[0-3]"))
            throw new ResponseStatusException(BAD_REQUEST);
        var now=Instant.now();
        var visible = visibleItems(account, project, source, now, request);
        var items = visible.items;
        boolean partial = visible.partial;
        items.removeIf(i->!source.equals("all") && !source.equals(i.source())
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
        // Keep the business revision and tool output independent of presentation preferences.
        Set<String> pinned = QuestionTools.active() ? Set.of() : new HashSet<>(data.db.queryForList(
            "select item_key from workbench_pin where account=?", String.class, account));
        var pins = items.stream().map(Item::key).filter(pinned::contains).toList();
        if (!pins.isEmpty()) items.sort(Comparator.comparing(item -> !pinned.contains(item.key())));
        String displayRevision = pins.isEmpty() ? revision : EvidenceSearch.digest(revision + sync.encode(pins));
        int start=0;
        if(cursor!=null) {
            if(!cursor.matches("[1-9][0-9]{0,7}[.][0-9a-f]{64}")) throw new ResponseStatusException(BAD_REQUEST);
            start=Integer.parseInt(cursor.split("[.]")[0]);
            if(start>=items.size() || !cursor.equals(token(start,displayRevision))) throw new ResponseStatusException(CONFLICT);
        }
        int end=Math.min(items.size(),start+30);
        return new Page(now.toString(),ZONE.getId(),partial?"partial":"complete",revision,items.size(),
            items.subList(start,end),pins,end<items.size()?token(end,displayRevision):null);
    }
    // Same membership, lifecycle and evidence rules for the brief and the filtered list.
    enum Projection { TODOS, LOCAL_BRIEF }
    List<Item> visibleDuties(String account,String project,Instant now,Projection projection) {
        // The brief has no live evidence check. Keep local responsibilities and deadlines only.
        var access=projection==Projection.TODOS?DutyCycles.authorized(data,sync,account):Map.<String,Map<Long,String>>of();
        var items=new ArrayList<Item>();
        data.db.query("""
            select t.project,t.id,p.creator,t.owner_account,t.responsibility_version,t.completed,t.cancellation_reason is not null,
              d.assignee,d.due_at,coalesce(d.plan_version,0),c.cycle,c.checked_by,c.access_key,c.action,c.evidence_needed,
              c.resolved,c.checked_at,c.owner_account,c.assignee,c.due_at,
              max(c.cycle) over(partition by t.id),o.account is null,a.account is null,
              (select e.occurred from delivery_task_event e where e.task=t.id order by seq desc limit 1),c.source_ids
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
                boolean visible=account.equals(r.getString(12)) && r.getString(13).equals(DutyCycles.access(access.get(space),r.getString(25)));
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
        if(projection==Projection.TODOS && !access.equals(DutyCycles.authorized(data,sync,account)))
            throw new ResponseStatusException(CONFLICT);
        var joined=data.db.queryForList("select project from delivery_member where account=? and accepted=true",String.class,account);
        if(items.stream().anyMatch(i->!joined.contains(i.project))) throw new ResponseStatusException(CONFLICT);
        return items;
    }

    private static String token(int offset,String revision) {
        return offset+"."+EvidenceSearch.digest(revision+"/"+offset);
    }
    private Item item(String project,String task,String account,String role,String due,String action,boolean closed,
                      boolean vacant,String status,int cycle,String at,Plan plan,Instant now) {
        var rank=TodoPriority.rank(due,vacant?"duty":action,closed,now,ZONE);
        return new Item(project,task,account,role,due,rank.level(),rank.reason(),rank.today(),rank.overdue(),
            !closed && !vacant && action.equals("confirm"),closed,vacant,status,cycle,at,plan,rank.deadline(),null,null);
    }
}
