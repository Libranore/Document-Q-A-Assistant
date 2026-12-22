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
    record Project(String id, String name, String creator, boolean accepted) {}
    record Name(String name) {}
    record Rename(String expectedName, String name) {}

    private static String validName(String name) {
        if (name == null || name.isBlank() || name.length() > 120)
            throw new ResponseStatusException(BAD_REQUEST);
        return name.strip();
    }
    record Member(String account, boolean accepted) {}
    static final String SELECT = """
        select p.id,p.name,p.creator,m.accepted from delivery_project p join delivery_member m on m.project=p.id
        where m.account=?
        """;
    private List<Project> projects(String sql, Object... args) {
        return data.db.query(SELECT + sql, (r,i) -> new Project(r.getString(1), r.getString(2), r.getString(3), r.getBoolean(4)), args);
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
        String name = validName(input.name);
        String id = UUID.randomUUID().toString();
        return data.tx.execute(status -> {
            data.db.update("insert into delivery_project(id,name,creator) values(?,?,?)", id, name, account);
            data.db.update("insert into delivery_member values(?,?,true)",id,account);
            return require(id,account);
        });
    }
    @PatchMapping(value="/{id}", consumes="application/json")
    Project rename(@PathVariable String id, @RequestBody Rename input, HttpServletRequest request) {
        String creator = Accounts.current(request);
        owner(id, creator);
        String name = validName(input.name);
        return data.tx.execute(tx -> {
            // The project name is the only editable setting. Compare the exact value shown in the editor.
            if (data.db.update("update delivery_project set name=? where id=? and creator=? and name=?",
                    name, id, creator, input.expectedName) != 1) throw new ResponseStatusException(CONFLICT);
            return require(id, creator);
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
        try { data.db.update("insert into delivery_member values(?,?,false)", id,member.account()); }
        catch (DuplicateKeyException e) { throw new ResponseStatusException(CONFLICT); }
        return new Member(member.account(),false);
    }
    @PostMapping(value="/{id}/accept", consumes="application/json") Project accept(@PathVariable String id,HttpServletRequest request) {
        String account=Accounts.current(request);
        return data.tx.execute(tx -> {
            if (data.db.update("update delivery_member set accepted=true where project=? and account=? and accepted=false",
                    id,account) == 0) {
                require(id,account); // Hide invitations which no longer exist.
                throw new ResponseStatusException(CONFLICT);
            }
            return require(id,account);
        });
    }
    @DeleteMapping("/{id}/members/{member}") void remove(@PathVariable String id,@PathVariable String member,
            @RequestHeader(name="X-Expected-Accepted",required=false) Boolean expected, HttpServletRequest request) {
        String creator=Accounts.current(request);
        owner(id,creator);
        if (creator.equals(member)) throw new ResponseStatusException(BAD_REQUEST);
        data.tx.executeWithoutResult(tx->{
            // Serialize with create/start/transfer and invalidate before deleting the membership.
            data.db.queryForObject("select id from delivery_project where id=? for update",String.class,id);
            // The legacy member page sends no precondition. Workbench distinguishes
            // withdrawing a pending invitation from ending an accepted membership.
            boolean accepted = data.db.queryForList(
                "select accepted from delivery_member where project=? and account=? for update",Boolean.class,id,member)
                .stream().findFirst().orElseThrow(() -> new ResponseStatusException(NOT_FOUND));
            if (expected != null && expected != accepted) throw new ResponseStatusException(CONFLICT);
            DeliveryTasks.endResponsibility(data,id,member);
            data.db.update("delete from delivery_member where project=? and account=?",id,member);
        });
    }
}
