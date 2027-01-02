package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import java.time.Instant;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@RequestMapping("/api/workbench/recent")
@ConditionalOnProperty(name="delivery.jdbc-url")
class RecentVisits {
    private final DeliveryDatabase data;
    private final PrivateProjects projects;
    private final ProjectQuestions questions;
    private final PersonalAuthorization personal;

    RecentVisits(DeliveryDatabase data,PrivateProjects projects,ProjectQuestions questions,PersonalAuthorization personal) {
        this.data=data;
        this.projects=projects;
        this.questions=questions;
        this.personal=personal;
    }

    enum Kind { document, task, conversation }
    record Location(UUID project,Kind kind,UUID id,int version,boolean filtered,int offset) {
        String space() { return project==null?"me":project.toString(); }
    }
    record Visit(UUID key,Location location,String membership,Instant visited) {}
    record Label(String title,int latest) {}
    record Item(UUID key,UUID project,Kind kind,UUID id,int version,boolean filtered,int offset,
                Instant visited,String title,int latest) {}

    @GetMapping
    List<Item> list(HttpServletRequest request) {
        return visible(request,null);
    }

    @GetMapping("/{key}")
    Item open(@PathVariable UUID key,HttpServletRequest request) {
        return visible(request,key).stream().findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
    }

    private List<Item> visible(HttpServletRequest request,UUID key) {
        var account=Accounts.current(request);
        var joined=projects.list(request);
        var visits=data.db.query("""
            select visit_id,space_id,kind,source_id,source_version,filtered,scroll_top,membership,visited
            from workbench_recent where account=?
            """+(key==null?"":" and visit_id=?")+" order by visited desc,visit_id",
            (r,i)->new Visit(r.getObject(1,UUID.class),
                new Location("me".equals(r.getString(2))?null:UUID.fromString(r.getString(2)),
                    Kind.valueOf(r.getString(3)),UUID.fromString(r.getString(4)),r.getInt(5),r.getBoolean(6),r.getInt(7)),
                r.getString(8),r.getTimestamp(9).toInstant()),
            key==null?new Object[]{account}:new Object[]{account,key});
        var items=new ArrayList<Item>();
        var histories=new HashMap<String,List<ProjectQuestions.HistoryEntry>>();
        for(var visit:visits) {
            var p=visit.location;
            if(p.project!=null && joined.stream().noneMatch(m->m.accepted() && m.id().equals(p.space())
                && m.membershipRevision().equals(visit.membership))) continue;
            label(account,p,histories).ifPresent(l->items.add(new Item(visit.key,p.project,p.kind,p.id,
                p.version,p.filtered,p.offset,visit.visited,l.title,l.latest)));
        }
        if(!joined.equals(projects.list(request))) throw new ResponseStatusException(CONFLICT);
        return items;
    }

    private Optional<Label> label(String account,Location p,Map<String,List<ProjectQuestions.HistoryEntry>> histories) {
        String id=p.id.toString();
        if(p.kind==Kind.task) {
            return data.db.query("select id from delivery_task where project=? and id=?",
                (r,i)->new Label("交付任务 · "+id.substring(0,8),0),p.space(),id).stream().findFirst();
        }
        if(p.kind==Kind.conversation) {
            if(p.project!=null) {
                return histories.computeIfAbsent(p.space(),s->questions.readableTurns(s,account)).stream()
                    .filter(t->id.equals(t.id())).findFirst()
                    .map(t->new Label(Objects.toString(t.organization().title(),"项目会话 · "+id.substring(0,8)),0));
            }
            return data.db.query("""
                select custom_title from conversation c where owner=? and c.id=?
                and exists(select 1 from conversation_turn t where t.conversation_id=c.id)
                """,(r,i)->new Label(Objects.toString(r.getString(1),"个人会话 · "+id.substring(0,8)),0),
                account,p.id).stream().findFirst();
        }
        String sql=p.project==null?"""
            select v.filename,(select max(w.version_number) from manual_version w where w.project_id=m.id
                and w.status='READY' and not w.archived)
            from project_manual m join manual_version v on v.project_id=m.id
            where m.owner=? and m.id=? and v.version_number=? and v.status='READY' and not v.archived
            """:"""
            select v.filename,(select max(w.number) from delivery_document_version w where w.document=d.id
                and not w.withdrawn and w.published<=current_timestamp)
            from delivery_document d join delivery_document_version v on v.document=d.id
            where d.project=? and d.id=? and v.number=? and not v.withdrawn and v.published<=current_timestamp
            """;
        return data.db.query(sql,(r,i)->new Label(r.getString(1),r.getInt(2)),
            p.project==null?account:p.space(),p.project==null?p.id:id,p.version).stream().findFirst();
    }

    @PostMapping
    Map<String,UUID> remember(@RequestBody Location p,HttpServletRequest request) {
        String account=Accounts.current(request);
        if(p.kind==null || p.id==null || p.offset<0 || p.offset>40_000_000 ||
            (p.kind==Kind.document?p.version<1:p.version!=0) || p.kind==Kind.task && p.project==null)
            throw new ResponseStatusException(BAD_REQUEST);
        String membership=p.project==null?"me":projects.require(p.space(),account).membershipRevision();
        if(label(account,p,new HashMap<>()).isEmpty()) throw new ResponseStatusException(NOT_FOUND);
        return data.tx.execute(tx->{
            // Serialize per viewer and keep an old link valid only for the same pinned version and membership.
            data.db.queryForObject("select account from delivery_account where account=? for update",String.class,account);
            if(p.project!=null && !membership.equals(projects.require(p.space(),account).membershipRevision()))
                throw new ResponseStatusException(NOT_FOUND);
            var args=new Object[]{account,p.space(),p.kind.name(),p.id.toString()};
            var previous=data.db.query("""
                select visit_id,membership,source_version from workbench_recent
                where account=? and space_id=? and kind=? and source_id=?
                """,(r,i)->membership.equals(r.getString(2)) && p.version==r.getInt(3)
                    ?r.getObject(1,UUID.class):UUID.randomUUID(),args);
            UUID key=previous.isEmpty()?UUID.randomUUID():previous.get(0);
            data.db.update("delete from workbench_recent where account=? and space_id=? and kind=? and source_id=?",args);
            data.db.update("""
                insert into workbench_recent(account,space_id,kind,source_id,membership,source_version,filtered,scroll_top,visit_id)
                values(?,?,?,?,?,?,?,?,?)
                """,account,p.space(),p.kind.name(),p.id.toString(),membership,p.version,p.filtered,p.offset,key);
            data.db.update("""
                delete from workbench_recent where account=? and visit_id in
                    (select visit_id from workbench_recent where account=? order by visited desc,visit_id offset 12 rows)
                """,account,account);
            GitLabReadGuard.requireCurrent(request,personal,account);
            return Map.of("key",key);
        });
    }
}
