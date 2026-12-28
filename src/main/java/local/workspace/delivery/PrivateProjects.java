package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@RequestMapping("/api/projects")
@ConditionalOnProperty(name="delivery.jdbc-url")
class PrivateProjects {
    private final DeliveryDatabase data;
    PrivateProjects(DeliveryDatabase data) { this.data = data; }
    record Project(String id, String name, String creator, boolean accepted, String membershipRevision) {}
    record Name(String name) {}
    record Member(String account, boolean accepted) {}
    static final String SELECT = """
        select p.id,p.name,p.creator,m.accepted,coalesce(v.revision,'initial')
        from delivery_project p join delivery_member m on m.project=p.id
        left join delivery_membership_revision v on v.project=m.project and v.account=m.account
        where m.account=?
        """;
    private List<Project> projects(String sql, Object... args) {
        return data.db.query(SELECT + sql, (r,i) -> new Project(r.getString(1), r.getString(2), r.getString(3), r.getBoolean(4),r.getString(5)), args);
    }
    Project require(String id, String account) {
        return projects(" and p.id=? and m.accepted=true", account, id).stream().findFirst()
            .orElseThrow(() -> new ResponseStatusException(NOT_FOUND));
    }
    void owner(String id, String account) {
        if (!require(id,account).creator.equals(account)) throw new ResponseStatusException(FORBIDDEN);
    }
    @GetMapping List<Project> list(HttpServletRequest request) { return projects(" order by p.name,p.id", Accounts.current(request)); }
    @GetMapping("/{id}") Project project(@PathVariable String id, HttpServletRequest request) { return require(id, Accounts.current(request)); }
    @PostMapping(consumes="application/json") Project create(@RequestBody Name input, HttpServletRequest request) {
        String account = Accounts.current(request);
        if (input.name == null || input.name.isBlank() || input.name.length()>120) throw new ResponseStatusException(BAD_REQUEST);
        String id = UUID.randomUUID().toString();
        return data.tx.execute(status -> {
            data.db.update("insert into delivery_project(id,name,creator) values(?,?,?)", id, input.name.strip(), account);
            data.db.update("insert into delivery_member values(?,?,true)",id,account);
            return require(id,account);
        });
    }
    @GetMapping("/{id}/members") List<Member> members(@PathVariable String id,HttpServletRequest request) {
        owner(id,Accounts.current(request));
        return data.db.query("select account,accepted from delivery_member where project=? order by account",
            (r,i) -> new Member(r.getString(1),r.getBoolean(2)), id);
    }
    @PostMapping(value="/{id}/members", consumes="application/json") Member invite(@PathVariable String id, @RequestBody Accounts.Identity member, HttpServletRequest request) {
        owner(id, Accounts.current(request));
        if (data.db.queryForList("select account from delivery_account where account=?",String.class,member.account()).isEmpty())
            throw new ResponseStatusException(NOT_FOUND);
        return data.tx.execute(tx -> {
            try { data.db.update("insert into delivery_member values(?,?,false)", id,member.account()); }
            catch (DuplicateKeyException e) { throw new ResponseStatusException(CONFLICT); }
            String revision=UUID.randomUUID().toString();
            data.db.update("insert into delivery_membership_revision(project,account,revision) values(?,?,?)",
                id,member.account(),revision);
            return new Member(member.account(),false);
        });
    }
    @PostMapping(value="/{id}/accept", consumes="application/json") Project accept(@PathVariable String id,HttpServletRequest request) {
        String account=Accounts.current(request);
        data.db.update("update delivery_member set accepted=true where project=? and account=?",id,account);
        return require(id,account);
    }
    @DeleteMapping("/{id}/members/{member}") void remove(@PathVariable String id,@PathVariable String member,HttpServletRequest request) {
        String creator=Accounts.current(request);
        owner(id,creator);
        if (creator.equals(member)) throw new ResponseStatusException(BAD_REQUEST);
        data.tx.executeWithoutResult(tx->{
            // Serialize with create/start/transfer and invalidate before deleting the membership.
            data.db.queryForObject("select id from delivery_project where id=? for update",String.class,id);
            DeliveryTasks.endResponsibility(data,id,member);
            data.db.update("delete from delivery_member where project=? and account=?",id,member);
        });
    }
}
