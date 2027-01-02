package local.workspace.delivery;

import com.fasterxml.jackson.annotation.JsonInclude;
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

    private final VisitMapper visits;
    private final Notifications notifications;

    ProjectOverview(DeliveryDatabase data,PrivateProjects projects,RepositorySync sync,WorkbenchTodos todos,VisitMapper visits,Notifications notifications) {
        this.notifications=notifications;
        this.visits=visits;
        this.todos=todos;
        this.data=data;
        this.projects=projects;
        this.sync=sync;
    }
    enum Window { today, week }
    enum Section { open, risks, changes, documents }
    record Entry(String key,String project,String title,Instant at,String reason,
                 @JsonInclude(JsonInclude.Include.NON_NULL) Boolean fresh) {
        Entry(String key,String project,String title,Instant at,String reason) {this(key,project,title,at,reason,null);}
    }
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
            select p.id,p.name,v.revision from delivery_project p join delivery_member m on m.project=p.id
            left join delivery_membership_revision v on v.project=p.id and v.account=m.account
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

    private Access access(String account,String project) {
        if(project==null) return access(account);
        var membership=projects.require(project,account);
        var connections=data.db.query("""
            select generation,paused from delivery_connection where account=? and project=?
            """,(r,i)->Arrays.asList(r.getString(1),r.getBoolean(2)),account,project);
        return new Access(Map.of(project,membership.name()),EvidenceSearch.digest(sync.encode(
            List.of(account,membership,connections,sync.personal.readVersion(account)))));
    }

    @GetMapping(params="access")
    Map<String,String> check(HttpServletRequest request,@RequestParam(required=false) String project,
                             @RequestParam(required=false) Window window) {
        String account=Accounts.current(request);
        if(window==null) return Map.of("accessRevision",access(account,project).revision);
        var current=facts(account,window,project);
        return Map.of("accessRevision",current.accessRevision,"factsRevision",current.factsRevision);
    }

    @GetMapping(params="!access")
    Result activity(@RequestParam(required=false) String project,@RequestParam(defaultValue="today") Window window,
                    @RequestParam(required=false) Section section,@RequestParam(required=false) String cursor,
                    HttpServletRequest request) {
        String account=Accounts.current(request);
        String space=project==null?"personal":project;
        var scope=access(account,project);
        Instant now=Instant.now().truncatedTo(ChronoUnit.MICROS);
        var previous=data.db.query("""
            select seen_at from workbench_visit where account=? and space_id=? and period=?
            """,(r,i)->r.getTimestamp(1).toInstant(),account,space,window.name()).stream().findFirst().orElse(null);
        var groups=collect(project,account,window,now,scope);
        var result=paginate(request,account,space,window,section,cursor,previous,now,groups,scope);
        if(!account.equals(Accounts.current(request))) throw new ResponseStatusException(CONFLICT);
        if(!scope.equals(access(account,project))) throw new ResponseStatusException(CONFLICT);
        return result;
    }

    // The worker builds the same local projection without a session, receipt or remote reads.
    record Facts(String factsRevision,String accessRevision,int open,int changes,int sharedVersions,long dutyChanges,Set<String> projects) {}
    Facts facts(String account,Window window,String project) {
        var scope=access(account,project);
        var now=Instant.now();
        var groups=collect(project,account,window,now,scope);
        if(!scope.equals(access(account,project))) throw new ResponseStatusException(CONFLICT);
        return new Facts(revision(account,project==null?"personal":project,window,now,groups),scope.revision,
            groups.get(Section.open).size(),groups.get(Section.changes).size(),groups.get(Section.documents).size(),
            groups.get(Section.changes).stream().filter(row->row.key.contains("/duty/")).count(),
            Set.copyOf(scope.joined.keySet()));
    }

    private String revision(String account,String space,Window window,Instant now,Map<Section,List<Entry>> groups) {
        return EvidenceSearch.digest(sync.encode(List.of(account,space,window,now.atZone(ZONE).toLocalDate(),groups)));
    }

    List<Entry> weeklyChanges(String project,String account) {
        projects.require(project,account);
        return collect(project,account,Window.week,Instant.now(),null).get(Section.changes).stream().limit(SIZE).toList();
    }

    private Map<Section,List<Entry>> collect(String project,String account,Window window,Instant now,Access scope) {
        Instant since=now.atZone(ZONE).toLocalDate().minusDays(window==Window.today?0:6).atStartOfDay(ZONE).toInstant();
        var groups=new EnumMap<Section,List<Entry>>(Section.class);
        for(var group:Section.values()) groups.put(group,new ArrayList<>());
        if(project==null) {
            personalDuties(groups,account,now,scope);
            assignments(groups.get(Section.changes),account,since,now);
            // Optional changes share the inbox visibility checks but never depend on read state.
            if(data.db.queryForObject("select exists(select 1 from workbench_follow where account=?)",Boolean.class,account)) {
                for(var item:notifications.visible(account)) {
                    if(item.target()==null || item.at().isBefore(since) || item.at().isAfter(now)) continue;
                    String name=scope.joined.get(item.project());
                    if(name==null) throw new ResponseStatusException(CONFLICT);
                    groups.get(Section.changes).add(new Entry("watch/"+item.ids().get(0),item.project(),
                        name+" · "+item.title(),item.at(),"关注动态"));
                }
            }
        }
        collectEvents(project,account,since,now,groups);
        // A membership can appear and disappear between the two access reads.
        if(scope!=null && groups.values().stream().flatMap(List::stream)
                .anyMatch(entry->!scope.joined.containsKey(entry.project)))
            throw new ResponseStatusException(CONFLICT);
        var byTime=Comparator.comparing(Entry::at,Comparator.nullsLast(Comparator.reverseOrder())).thenComparing(Entry::key);
        groups.forEach((group,rows)->{
            if(project!=null || group==Section.changes) rows.sort(byTime);
        });
        return groups;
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
                where d.project=? and not v.withdrawn and v.published>=? and v.published<=?
                """,r->{
                    var entry=new Entry(r.getString(1)+"/"+r.getInt(2),project,r.getString(3),
                        r.getTimestamp(4).toInstant(),"共享版本 V"+r.getInt(2));
                    groups.get(Section.documents).add(entry);
                    groups.get(Section.changes).add(entry);
                },project,Timestamp.from(since),Timestamp.from(now));
        }
    }

    private Set<String> seenKeys(String account,String space,Window window) {
        if(space.equals("personal")) return new HashSet<>(data.db.queryForList("""
            select event_key from workbench_brief_seen where account=? and period=?
            """,String.class,account,window.name()));
        return new HashSet<>(data.db.queryForList("""
            select event_key from workbench_project_seen where account=? and space_id=? and period=?
            """,String.class,account,space,window.name()));
    }

    private List<Entry> mark(List<Entry> rows,Set<String> seen) {
        return rows.stream().map(e->new Entry(e.key,e.project,e.title,e.at,e.reason,!seen.contains(e.key))).toList();
    }

    private Result paginate(HttpServletRequest request,String account,String space,Window window,Section section,
                            String cursor,Instant previous,Instant now,Map<Section,List<Entry>> groups,
                            Access scope) {
        var counts=new EnumMap<Section,Integer>(Section.class);
        var highlights=new EnumMap<Section,List<Entry>>(Section.class);
        groups.forEach((group,rows)->{
            counts.put(group,rows.size());
            highlights.put(group,rows.stream().limit(3).toList());
        });
        String revision=revision(account,space,window,now,groups);
        // Personal summary pages show the actual changes since the last display.
        // Metric details still cover the entire calendar window.
        boolean personal=space.equals("personal");
        boolean brief=personal && section==null;
        var rows=brief?groups.get(Section.changes)
            :section==null?List.<Entry>of():groups.get(section);
        String accessRevision=scope.revision;
        String binding=sync.encode(Arrays.asList(request.getSession().getAttribute("generation"),revision,section,
            accessRevision));
        int start=0;
        if(cursor!=null) {
            if(!cursor.matches("[1-9][0-9]{0,7}[.][0-9a-f]{64}")) throw new ResponseStatusException(BAD_REQUEST);
            start=Integer.parseInt(cursor.split("[.]")[0]);
            if(start>=rows.size() || !cursor.equals(page(binding,start))) throw new ResponseStatusException(CONFLICT);
        }
        // Page offsets belong to the immutable fact order, never to the shrinking unread list.
        var seen=personal && !brief?Set.<String>of():seenKeys(account,space,window);
        int end=start;
        List<Entry> displayed=new ArrayList<>(SIZE);
        while(end<rows.size()) {
            var row=rows.get(end);
            if(!brief || !seen.contains(row.key)) {
                if(displayed.size()==SIZE) break;
                displayed.add(row);
            }
            end++;
        }
        boolean events=section==Section.changes || section==Section.documents;
        if(!personal) {
            for(var group:List.of(Section.changes,Section.documents))
                highlights.put(group,mark(highlights.get(group),seen));
            if(events) displayed=mark(displayed,seen);
        }
        Receipt receipt=null;
        if(section==null || !personal && events) {
            // The timeline and document preview can show the same published version.
            var shown=!personal && section==null
                ?java.util.stream.Stream.concat(highlights.get(Section.changes).stream(),highlights.get(Section.documents).stream())
                :displayed.stream();
            var changes=shown.map(row->new Change(row.key,row.at)).distinct().toList();
            receipt=issue(request,new Display(account,space,window,now,accessRevision,changes));
        }
        return new Result(now,ZONE.getId(),previous,revision,counts,highlights,displayed,
            end<rows.size()?page(binding,end):null,receipt,brief?scope.joined:null,accessRevision);
    }

    private void personalDuties(Map<Section,List<Entry>> groups,String account,Instant now,Access scope) {
        var names=scope.joined;
        // Only deadlines can be ordered without rechecking evidence. Keep one row per task.
        var tasks=new LinkedHashMap<String,Entry>();
        todos.visibleDuties(account,null,now,WorkbenchTodos.Projection.LOCAL_BRIEF).stream().filter(item->!item.closed())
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
        var cutoff=display.asOf.atZone(ZONE).toLocalDate().minusDays(display.window==Window.today?0:6)
            .atStartOfDay(ZONE).toInstant();
        if(!display.space.equals("personal")) {
            data.db.update("delete from workbench_project_seen where account=? and space_id=? and period=? and occurred<?",
                account,display.space,period,Timestamp.from(cutoff));
            for(var change:display.changes) data.db.update("""
                insert into workbench_project_seen(account,space_id,period,event_key,occurred)
                values(?,?,?,?,?) on conflict do nothing
                """,account,display.space,period,change.key,Timestamp.from(change.at));
            return;
        }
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
            String project=display.space.equals("personal")?null:display.space;
            if(project!=null) projects.lockTarget(request,project,account);
            if(!access(account,project).revision.equals(display.accessRevision)) throw new ResponseStatusException(CONFLICT);
            recordChanges(display);
            GitLabReadGuard.requireCurrent(request,sync.personal,account);
            var at=Timestamp.from(display.asOf);
            visits.create(account,display.space,display.window.name(),at);
            visits.advance(account,display.space,display.window.name(),at);
        });
        return Map.of("recorded",true);
    }
}
