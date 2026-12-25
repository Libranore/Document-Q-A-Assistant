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
    record Display(String account,String space,Window window,Instant asOf,Set<String> projects) {}
    record Result(Instant asOf,String zone,Instant previous,String factsRevision,Map<Section,Integer> counts,
                  Map<Section,List<Entry>> highlights,List<Entry> items,String nextCursor,Receipt receipt,Instant sourceTime) {}

    @GetMapping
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
        if(project==null) personalDuties(groups,account,now,request);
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
        Instant sourceTime=project==null?lastSync(account,groups):null;
        if(!account.equals(Accounts.current(request))) throw new ResponseStatusException(CONFLICT);
        if(project!=null) projects.require(project,account);
        else {
            var joined=data.db.queryForList("select project from delivery_member where account=? and accepted=true",String.class,account);
            if(groups.values().stream().flatMap(List::stream).anyMatch(e->!joined.contains(e.project)))
                throw new ResponseStatusException(CONFLICT);
        }
        var counts=new EnumMap<Section,Integer>(Section.class);
        var highlights=new EnumMap<Section,List<Entry>>(Section.class);
        groups.forEach((group,rows)->{
            var byTime=Comparator.comparing(Entry::at,Comparator.nullsLast(Comparator.reverseOrder())).thenComparing(Entry::key);
            if(project!=null || group==Section.changes) rows.sort(byTime);
            counts.put(group,rows.size());
            highlights.put(group,rows.stream().limit(3).toList());
        });
        String revision=EvidenceSearch.digest(sync.encode(List.of(account,space,window,groups)));
        // Personal summary pages show the actual changes since the last display.
        // Metric details still cover the entire calendar window.
        boolean brief=project==null && section==null;
        var rows=brief?groups.get(Section.changes).stream()
            .filter(entry->previous==null || entry.at.isAfter(previous)).toList()
            :section==null?List.<Entry>of():groups.get(section);
        String binding=sync.encode(Arrays.asList(request.getSession().getAttribute("generation"),revision,section,
            brief?previous:null));
        int start=0;
        if(cursor!=null) {
            if(!cursor.matches("[1-9][0-9]{0,7}[.][0-9a-f]{64}")) throw new ResponseStatusException(BAD_REQUEST);
            start=Integer.parseInt(cursor.split("[.]")[0]);
            if(start>=rows.size() || !cursor.equals(page(binding,start))) throw new ResponseStatusException(CONFLICT);
        }
        int end=Math.min(start+SIZE,rows.size());
        // Do not acknowledge a truncated preview or a detail page.
        Set<String> sources=new HashSet<>();
        if(brief) groups.values().forEach(entries->entries.forEach(entry->sources.add(entry.project)));
        Receipt receipt=section==null && end==rows.size()
            ?issue(request,new Display(account,space,window,now,sources)):null;
        return new Result(now,ZONE.getId(),previous,revision,counts,highlights,rows.subList(start,end),
            end<rows.size()?page(binding,end):null,receipt,sourceTime);
    }

    private Instant lastSync(String account,Map<Section,List<Entry>> groups) {
        var active=DutyCycles.authorized(data,sync,account);
        Set<String> spaces=new HashSet<>();
        groups.values().forEach(entries->entries.forEach(entry->spaces.add(entry.project)));
        if(active.isEmpty() || spaces.isEmpty()) return null;
        var times=new ArrayList<Instant>();
        data.db.query("""
            select project,repository_id,last_success from delivery_repository_sync
            where account=? and healthy=true and instance=? and last_success is not null
            """,r->{
                String project=r.getString(1);
                if(spaces.contains(project) && active.getOrDefault(project,Map.of()).containsKey(r.getLong(2)))
                    times.add(Instant.parse(r.getString(3)));
            },account,sync.git.host);
        if(!active.equals(DutyCycles.authorized(data,sync,account))) throw new ResponseStatusException(CONFLICT);
        return times.stream().max(Comparator.naturalOrder()).orElse(null);
    }

    private void personalDuties(Map<Section,List<Entry>> groups,String account,Instant now,HttpServletRequest request) {
        var names=new HashMap<String,String>();
        data.db.query("""
            select p.id,p.name from delivery_project p join delivery_member m on m.project=p.id
            where m.account=? and m.accepted=true
            """,r->{names.put(r.getString(1),r.getString(2));},account);
        // One task can give the same person several duties. Count it once, highest priority first.
        var tasks=new LinkedHashMap<String,Entry>();
        todos.visibleDuties(account,null,now,request).stream().filter(item->!item.closed())
            .sorted(Comparator.comparing(WorkbenchTodos.Item::priority)
                .thenComparing(WorkbenchTodos.Item::deadline,Comparator.nullsLast(Comparator.naturalOrder()))
                .thenComparing(WorkbenchTodos.Item::key))
            .forEach(item->{
                if(!names.containsKey(item.project())) throw new ResponseStatusException(CONFLICT);
                String title=names.get(item.project())+" · 交付 "+item.task().substring(0,8);
                String role=item.unassigned()?"待分配":item.role().equals("evidence")?"补证":"确认";
                var entry=new Entry(item.task(),item.project(),title,item.at()==null?null:Instant.parse(item.at()),
                    item.priority()+" · "+role+" · "+item.reason()+" · "+item.status());
                tasks.putIfAbsent(item.task(),entry);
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

    @PostMapping("/seen")
    Map<String,Boolean> seen(@RequestBody Receipt receipt,HttpServletRequest request) {
        String account=Accounts.current(request);
        var pending=pending(request);
        Display display;
        synchronized(pending) {display=pending.remove(receipt.token);}
        if(display==null || !account.equals(display.account)) throw new ResponseStatusException(CONFLICT);
        data.tx.executeWithoutResult(tx->{
            if(!display.space.equals("personal")) projects.require(display.space,account);
            if(!display.projects.isEmpty() && !data.db.queryForList(
                    "select project from delivery_member where account=? and accepted=true",String.class,account)
                    .containsAll(display.projects)) throw new ResponseStatusException(CONFLICT);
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
