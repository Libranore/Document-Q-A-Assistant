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

    ProjectOverview(DeliveryDatabase data,PrivateProjects projects,RepositorySync sync) {
        this.data=data;
        this.projects=projects;
        this.sync=sync;
    }
    enum Window { today, week }
    enum Section { open, risks, changes, documents }
    record Entry(String key,String project,String title,Instant at,String reason,Boolean fresh) {
        Entry(String key,String project,String title,Instant at,String reason) {this(key,project,title,at,reason,null);}
    }
    record Receipt(String token) {}
    record Display(String account,String space,Window window,Instant asOf,List<Entry> shown) {}
    record Result(Instant asOf,String zone,Instant previous,String factsRevision,Map<Section,Integer> counts,
                  Map<Section,List<Entry>> highlights,List<Entry> items,String nextCursor,Receipt receipt) {}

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
                if(r.getInt(8)==r.getInt(11) && !r.getBoolean(4) && !r.getBoolean(5)) {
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
            rows.sort(project==null && group!=Section.changes?Comparator.comparing(Entry::project).thenComparing(byTime):byTime);
            counts.put(group,rows.size());
            highlights.put(group,rows.stream().limit(3).toList());
        });
        String revision=EvidenceSearch.digest(sync.encode(List.of(account,space,window,groups)));
        var rows=section==null?List.<Entry>of():groups.get(section);
        String binding=sync.encode(Arrays.asList(request.getSession().getAttribute("generation"),revision,section));
        int start=0;
        if(cursor!=null) {
            if(!cursor.matches("[1-9][0-9]{0,7}[.][0-9a-f]{64}")) throw new ResponseStatusException(BAD_REQUEST);
            start=Integer.parseInt(cursor.split("[.]")[0]);
            if(start>=rows.size() || !cursor.equals(page(binding,start))) throw new ResponseStatusException(CONFLICT);
        }
        int end=Math.min(start+SIZE,rows.size());
        var displayed=rows.subList(start,end);
        boolean events=section==Section.changes || section==Section.documents;
        if(project!=null) {
            var seen=new HashSet<>(data.db.queryForList("""
                select event_key from workbench_project_seen where account=? and space_id=? and period=?
                """,String.class,account,space,window.name()));
            for(var group:List.of(Section.changes,Section.documents))
                highlights.put(group,mark(highlights.get(group),seen));
            if(events) displayed=mark(displayed,seen);
        }
        var shown=section==null?highlights.get(Section.changes):displayed;
        Receipt receipt=section==null || project!=null && events
            ?issue(request,new Display(account,space,window,now,List.copyOf(shown))):null;
        return new Result(now,ZONE.getId(),previous,revision,counts,highlights,displayed,
            end<rows.size()?page(binding,end):null,receipt);
    }

    private List<Entry> mark(List<Entry> rows,Set<String> seen) {
        return rows.stream().map(e->new Entry(e.key,e.project,e.title,e.at,e.reason,!seen.contains(e.key))).toList();
    }

    private void recordProject(Display display) {
        var cutoff=display.asOf.atZone(ZONE).toLocalDate().minusDays(display.window==Window.today?0:6)
            .atStartOfDay(ZONE).toInstant();
        data.db.update("delete from workbench_project_seen where account=? and space_id=? and period=? and occurred<?",
            display.account,display.space,display.window.name(),Timestamp.from(cutoff));
        for(var item:display.shown) data.db.update("""
            insert into workbench_project_seen(account,space_id,period,event_key,occurred)
            values(?,?,?,?,?) on conflict do nothing
            """,display.account,display.space,display.window.name(),item.key,Timestamp.from(item.at));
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
            if(!display.space.equals("personal")) {
                projects.require(display.space,account);
                recordProject(display);
            }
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
