package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import java.sql.Timestamp;
import java.time.*;
import java.time.temporal.ChronoUnit;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
@RequestMapping("/api/workbench/activity")
class ProjectOverview {
    private static final ZoneId ZONE=ZoneId.of("Asia/Shanghai");
    private static final int SIZE=10;
    private final DeliveryDatabase data;
    private final PrivateProjects projects;
    private final RepositorySync sync;
    private final WorkbenchTodos todos;

    ProjectOverview(DeliveryDatabase data,PrivateProjects projects,RepositorySync sync,WorkbenchTodos todos) {
        this.todos=todos;
        this.data=data;
        this.projects=projects;
        this.sync=sync;
    }
    enum Window { today, week }
    enum Section { open, risks, changes, documents }
    record Entry(String key,String project,String title,Instant at,String reason) {}
    record Receipt(String token) {}
    record Display(String account,String space,Window window,Instant asOf,String accessRevision,List<Change> changes) {}
    record Change(String key,Instant at) {}
    record Access(Map<String,String> joined,String revision) {}
    record Result(Instant asOf,String zone,Instant previous,String factsRevision,Map<Section,Integer> counts,
                  Map<Section,List<Entry>> highlights,List<Entry> items,String nextCursor,Receipt receipt,Map<String,String> joined,String accessRevision) {}

    private Access access(String account) {
        var joined=new TreeMap<String,String>();
        var memberships=new TreeMap<String,String>();
        data.db.query("""
            select p.id,p.name,coalesce(v.revision,'initial') from delivery_project p
            join delivery_member m on m.project=p.id
            left join delivery_membership_revision v on v.project=m.project and v.account=m.account
            where m.account=? and m.accepted=true
            """,r->{
                joined.put(r.getString(1),r.getString(2));
                memberships.put(r.getString(1),r.getString(3));
            },account);
        var connections=data.db.query("""
            select c.project,c.generation,c.paused from delivery_connection c
            join delivery_member m on m.project=c.project and m.account=c.account and m.accepted=true
            where c.account=? order by c.project
            """,(r,i)->Arrays.asList(r.getString(1),r.getString(2),r.getBoolean(3)),account);
        return new Access(joined,EvidenceSearch.digest(sync.encode(List.of(account,joined,memberships,connections,
            sync.personal.readVersion(account)))));
    }

    @GetMapping(params="access")
    Map<String,String> check(HttpServletRequest request) {
        return Map.of("accessRevision",access(Accounts.current(request)).revision);
    }

    @GetMapping(params="!access")
    Result activity(@RequestParam(required=false) String project,@RequestParam(defaultValue="today") Window window,
                    @RequestParam(required=false) Section section,@RequestParam(required=false) String cursor,
                    HttpServletRequest request) {
        String account=Accounts.current(request);
        String space=project==null?"personal":project;
        if(project!=null) projects.require(project,account);
        Instant now=Instant.now().truncatedTo(ChronoUnit.MICROS);
        Instant since=now.atZone(ZONE).toLocalDate().minusDays(window==Window.today?0:6).atStartOfDay(ZONE).toInstant();
        var previous=data.db.query("""
            select seen_at from workbench_visit where account=? and space_id=? and period=?
            """,(r,i)->r.getTimestamp(1).toInstant(),account,space,window.name()).stream().findFirst().orElse(null);
        var groups=new EnumMap<Section,List<Entry>>(Section.class);
        for(var group:Section.values()) groups.put(group,new ArrayList<>());
        var scope=project==null?access(account):null;
        if(scope!=null) {
            personalDuties(groups,account,now,request,scope);
            assignments(groups.get(Section.changes),account,since,now);
        }
        collectEvents(project,account,since,now,groups);
        // A temporary membership can appear and disappear between the two access reads.
        // Check every collected row before deriving counts, highlights, cursors or receipts.
        if(scope!=null && groups.values().stream().flatMap(List::stream)
                .anyMatch(entry->!scope.joined.containsKey(entry.project)))
            throw new ResponseStatusException(CONFLICT);
        var result=paginate(request,account,space,window,section,cursor,previous,now,groups,scope);
        if(!account.equals(Accounts.current(request))) throw new ResponseStatusException(CONFLICT);
        if(scope==null) projects.require(project,account);
        else if(!scope.equals(access(account))) throw new ResponseStatusException(CONFLICT);
        return result;
    }

    private void assignments(List<Entry> changes,String account,Instant since,Instant now) {
        data.db.query("""
            select t.project,t.id,p.name,e.plan_version,e.occurred,e.action from workbench_duty_event e
            join delivery_task t on t.id=e.task join delivery_project p on p.id=t.project
            join delivery_member m on m.project=t.project and m.account=e.assignee and m.accepted=true
            where e.assignee=? and t.draft_version is null and e.occurred>=? and e.occurred<=?
            """,r->{
                var task=r.getString(2);
                changes.add(new Entry(task+"/duty/"+r.getInt(4),r.getString(1),
                    r.getString(3)+" · 交付 "+task.substring(0,8),r.getTimestamp(5).toInstant(),r.getString(6)));
            },account,Timestamp.from(since),Timestamp.from(now));
    }

    private void collectEvents(String project,String account,Instant since,Instant now,Map<Section,List<Entry>> groups) {
        // Local shared events only. The report and restricted repository details remain separate.
        data.db.query("""
            select t.project,t.id,t.owner_account,t.completed,t.cancellation_reason is not null,t.viewed_revision,
              o.account is null,e.seq,e.action,e.occurred,max(e.seq) over(partition by t.id),
              t.viewed_by,t.viewed_at,p.name
            from delivery_task t join delivery_project p on p.id=t.project join delivery_member m on m.project=t.project and m.accepted=true and m.account=?
            left join delivery_member o on o.project=t.project and o.accepted=true and o.account=t.owner_account
            left join delivery_task_event e on e.task=t.id
            where t.draft_version is null and
            """+(project==null?" t.owner_account=?":" t.project=?"),r->{
                String id=r.getString(2),title=(project==null?r.getString(14)+" · ":"")+"交付 "+id.substring(0,8);
                Instant at=r.getString(10)==null?null:Instant.parse(r.getString(10));
                if(project!=null && r.getInt(8)==r.getInt(11) && !r.getBoolean(4) && !r.getBoolean(5)) {
                    boolean vacant=r.getBoolean(7);
                    // The shared event stream cannot establish the latest visible report revision.
                    // Only show the absence of a personal reading in this term. Never imply a current approval.
                    boolean mine=account.equals(r.getString(3));
                    boolean unread=mine && (!account.equals(r.getString(12)) || r.getString(13)==null || r.getObject(6)==null);
                    var item=new Entry(id,r.getString(1),title,at,vacant?"待分配":r.getString(3)+(unread?" · 待阅读核对":" · 待处理"));
                    groups.get(Section.open).add(item);
                    // The shared workflow has no proof of risk clearance until a terminal decision.
                    // Do not infer approved tests from the reading marker or another person's report.
                    if(vacant || mine)
                        groups.get(Section.risks).add(new Entry(id,r.getString(1),title,at,
                            vacant?"待分配":unread?"本人本任期尚未阅读":"仍待本人处理 · 证据风险需复核"));
                }
                if(at!=null && !at.isBefore(since) && !at.isAfter(now))
                    groups.get(Section.changes).add(new Entry(id+"/"+r.getInt(8),r.getString(1),title,at,r.getString(9)));
            },account,project==null?account:project);
        if(project!=null) {
            data.db.query("""
                select d.id,v.number,v.filename,v.published from delivery_document d
                join delivery_document_version v on v.document=d.id
                where d.project=? and v.published>=? and v.published<=?
                """,r->{
                    var entry=new Entry(r.getString(1)+"/"+r.getInt(2),project,r.getString(3),
                        r.getTimestamp(4).toInstant(),"共享版本 V"+r.getInt(2));
                    groups.get(Section.documents).add(entry);
                    groups.get(Section.changes).add(entry);
                },project,Timestamp.from(since),Timestamp.from(now));
        }
    }

    private List<Entry> unseen(List<Entry> changes,String account,Window window) {
        var seen=new HashSet<>(data.db.queryForList("""
            select event_key from workbench_brief_seen where account=? and period=?
            """,String.class,account,window.name()));
        return changes.stream().filter(entry->!seen.contains(entry.key)).toList();
    }

    private Result paginate(HttpServletRequest request,String account,String space,Window window,Section section,
                            String cursor,Instant previous,Instant now,Map<Section,List<Entry>> groups,
                            Access scope) {
        var counts=new EnumMap<Section,Integer>(Section.class);
        var highlights=new EnumMap<Section,List<Entry>>(Section.class);
        groups.forEach((group,rows)->{
            var byTime=Comparator.comparing(Entry::at,Comparator.nullsLast(Comparator.reverseOrder())).thenComparing(Entry::key);
            if(scope==null || group==Section.changes) rows.sort(byTime);
            counts.put(group,rows.size());
            highlights.put(group,rows.stream().limit(3).toList());
        });
        String revision=EvidenceSearch.digest(sync.encode(List.of(account,space,window,groups)));
        // Personal summary pages show the actual changes since the last display.
        // Metric details still cover the entire calendar window.
        boolean brief=scope!=null && section==null;
        var rows=brief?groups.get(Section.changes)
            :section==null?List.<Entry>of():groups.get(section);
        String accessRevision=scope==null?null:scope.revision;
        String binding=sync.encode(Arrays.asList(request.getSession().getAttribute("generation"),revision,section,
            accessRevision));
        int start=0;
        if(cursor!=null) {
            if(!cursor.matches("[1-9][0-9]{0,7}[.][0-9a-f]{64}")) throw new ResponseStatusException(BAD_REQUEST);
            start=Integer.parseInt(cursor.split("[.]")[0]);
            if(start>=rows.size() || !cursor.equals(page(binding,start))) throw new ResponseStatusException(CONFLICT);
        }
        // Cursor offsets refer to the stable event order, even after a prior page is acknowledged.
        var remaining=rows.subList(start,rows.size());
        if(brief) remaining=unseen(remaining,account,window);
        var displayed=remaining.subList(0,Math.min(SIZE,remaining.size()));
        int end=remaining.size()>SIZE?rows.indexOf(remaining.get(SIZE)):rows.size();
        Receipt receipt=null;
        if(section==null) {
            var changes=displayed.stream().map(row->new Change(row.key,row.at)).toList();
            receipt=issue(request,new Display(account,space,window,now,accessRevision,changes));
        }
        return new Result(now,ZONE.getId(),previous,revision,counts,highlights,displayed,
            end<rows.size()?page(binding,end):null,receipt,brief?scope.joined:null,accessRevision);
    }

    private void personalDuties(Map<Section,List<Entry>> groups,String account,Instant now,HttpServletRequest request,
                                Access scope) {
        var names=scope.joined;
        // Only deadlines can be ordered without rechecking evidence. Keep one row per task.
        var tasks=new LinkedHashMap<String,Entry>();
        todos.visibleDuties(account,null,now,request,WorkbenchTodos.Projection.LOCAL_BRIEF).stream().filter(item->!item.closed())
            .sorted(Comparator.comparing(WorkbenchTodos.Item::deadline,Comparator.nullsLast(Comparator.naturalOrder()))
                .thenComparing(WorkbenchTodos.Item::key))
            .forEach(item->{
                if(!names.containsKey(item.project())) throw new ResponseStatusException(CONFLICT);
                String title=names.get(item.project())+" · 交付 "+item.task().substring(0,8);
                String role=item.unassigned()?"待分配":item.role().equals("evidence")?"补证":"确认";
                String due=item.due()==null?"未设期限":item.reason()+" · 截止 "+item.due();
                var entry=new Entry(item.task(),item.project(),title,item.at()==null?null:Instant.parse(item.at()),
                    role+" · "+due+" · "+item.status());
                tasks.merge(item.task(),entry,(first,other)->new Entry(first.key,first.project,first.title,
                    first.at,first.reason+"；"+other.reason));
            });
        groups.get(Section.open).addAll(tasks.values());
        groups.get(Section.risks).addAll(tasks.values());
    }

    private String page(String binding,int start) {
        return start+"."+EvidenceSearch.digest(binding+"/"+start);
    }

    // Keep bounded, single-use acknowledgements, separate from all delivery read permissions.
    private static final class Pending extends LinkedHashMap<String,Display> {}
    private Pending pending(HttpServletRequest request) {
        var session=request.getSession(false);
        synchronized(session) {
            String key=ProjectOverview.class.getName();
            if(!(session.getAttribute(key) instanceof Pending)) session.setAttribute(key,new Pending());
            return (Pending)session.getAttribute(key);
        }
    }
    private Receipt issue(HttpServletRequest request,Display display) {
        var pending=pending(request);
        String token=UUID.randomUUID().toString();
        synchronized(pending) {
            if(pending.size()>=32) pending.remove(pending.keySet().iterator().next());
            pending.put(token,display);
        }
        return new Receipt(token);
    }

    private void recordChanges(Display display) {
        String account=display.account,period=display.window.name();
        if(!access(account).revision.equals(display.accessRevision)) throw new ResponseStatusException(CONFLICT);
        var cutoff=display.asOf.atZone(ZONE).toLocalDate().minusDays(display.window==Window.today?0:6)
            .atStartOfDay(ZONE).toInstant();
        data.db.update("delete from workbench_brief_seen where account=? and period=? and occurred<?",
            account,period,Timestamp.from(cutoff));
        if(!display.changes.isEmpty()) data.db.batchUpdate("""
            insert into workbench_brief_seen(account,period,event_key,occurred) values(?,?,?,?) on conflict do nothing
            """,display.changes,100,(statement,change)->{
                statement.setString(1,account);
                statement.setString(2,period);
                statement.setString(3,change.key);
                statement.setTimestamp(4,Timestamp.from(change.at));
            });
    }

    @PostMapping("/seen")
    Map<String,Boolean> seen(@RequestBody Receipt receipt,HttpServletRequest request) {
        String account=Accounts.current(request);
        var pending=pending(request);
        Display display;
        synchronized(pending) {display=pending.remove(receipt.token);}
        if(display==null || !account.equals(display.account)) throw new ResponseStatusException(CONFLICT);
        data.tx.executeWithoutResult(tx->{
            if(!display.space.equals("personal")) projects.require(display.space,account);
            else recordChanges(display);
            GitLabReadGuard.requireCurrent(request,sync.personal,account);
            var at=Timestamp.from(display.asOf);
            data.db.update("""
                insert into workbench_visit(account,space_id,period,seen_at) values(?,?,?,?) on conflict do nothing
                """,account,display.space,display.window.name(),at);
            data.db.update("""
                update workbench_visit set seen_at=? where account=? and space_id=? and period=? and seen_at<?
                """,at,account,display.space,display.window.name(),at);
        });
        return Map.of("recorded",true);
    }
}
