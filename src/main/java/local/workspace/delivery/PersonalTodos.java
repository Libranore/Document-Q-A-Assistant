package local.workspace.delivery;

import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.http.HttpServletRequest;
import java.time.*;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@RequestMapping("/api/workbench/personal-todos")
@ConditionalOnProperty(name="delivery.jdbc-url")
class PersonalTodos {
    private final DeliveryDatabase data;
    private final PersonalTodoMapper mapper;

    PersonalTodos(DeliveryDatabase data,PersonalTodoMapper mapper) {
        this.data=data;
        this.mapper=mapper;
    }

    record Draft(String title,String note,String due,String project) {}
    record Detail(String title,String note,int version) {}
    record Receipt(String id,int version) {}

    private static String clean(String value) {
        return Objects.toString(value,"").replaceAll("(?U)^\\s+|\\s+$","");
    }

    private static Draft checked(Draft input) {
        String title=clean(input.title), note=clean(input.note), due=clean(input.due);
        if(title.isEmpty() || title.length()>200 || note.length()>1000 || due.length()>64)
            throw new ResponseStatusException(BAD_REQUEST);
        try {
            TodoPriority.rank(due,"personal",false,Instant.now(),WorkbenchTodos.ZONE);
        } catch(DateTimeException e) { throw new ResponseStatusException(BAD_REQUEST); }
        return new Draft(title,note,due.isEmpty()?null:due,input.project);
    }

    private void requireLink(String account,String project) {
        if(project!=null && data.db.queryForList("""
            select project from delivery_member where project=? and account=? and accepted for update
            """,String.class,project,account).isEmpty()) throw new ResponseStatusException(NOT_FOUND);
    }

    private String owner(HttpServletRequest request) {
        String account=Accounts.current(request);
        String generation=request.getHeader("X-Session-Generation");
        if(generation!=null && !generation.equals(request.getSession(false).getAttribute("generation")))
            throw new ResponseStatusException(CONFLICT);
        return account;
    }

    @PostMapping
    Receipt create(@RequestBody Draft input,HttpServletRequest request) {
        String account=owner(request);
        var draft=checked(input);
        return data.tx.execute(tx->{
            requireLink(account,draft.project);
            String id=UUID.randomUUID().toString();
            mapper.create(id,account,draft,Instant.now().toString());
            return new Receipt(id,1);
        });
    }

    private static String changed(JsonNode input,String field,String existing) {
        if(!input.has(field)) return existing;
        if(input.get(field).isNull()) return null;
        if(!input.get(field).isTextual()) throw new ResponseStatusException(BAD_REQUEST);
        return input.get(field).textValue();
    }

    @PatchMapping("/{id}")
    Receipt update(@PathVariable String id,@RequestBody JsonNode input,HttpServletRequest request) {
        String account=owner(request);
        if(!input.path("version").isInt() || input.size()<2) throw new ResponseStatusException(BAD_REQUEST);
        int version=input.get("version").intValue();
        boolean complete=input.has("closed");
        if(complete && (!input.get("closed").booleanValue() || input.size()!=2))
            throw new ResponseStatusException(BAD_REQUEST);
        input.fieldNames().forEachRemaining(field->{
            if(!Set.of("version","closed","title","note","project","due").contains(field))
                throw new ResponseStatusException(BAD_REQUEST);
        });
        return data.tx.execute(tx->{
            record Current(Draft draft,int version,boolean closed) {}
            var current=data.db.query("""
                select title,note,due_at,project,revision,closed from workbench_personal_todo
                where account=? and id=? for update
                """,(r,i)->new Current(new Draft(r.getString(1),r.getString(2),r.getString(3),r.getString(4)),
                    r.getInt(5),r.getBoolean(6)),account,id).stream().findFirst()
                .orElseThrow(()->new ResponseStatusException(NOT_FOUND));
            if(complete && current.closed && current.version==version+1) return new Receipt(id,current.version);
            if(current.closed || current.version!=version) throw new ResponseStatusException(CONFLICT);
            var old=current.draft;
            var draft=checked(new Draft(changed(input,"title",old.title),changed(input,"note",old.note),
                changed(input,"due",old.due),changed(input,"project",old.project)));
            if(input.has("project")) requireLink(account,draft.project);
            if(mapper.update(id,account,version,draft,complete,Instant.now().toString())!=1)
                throw new ResponseStatusException(CONFLICT);
            return new Receipt(id,version+1);
        });
    }

    void append(List<WorkbenchTodos.Item> items,String account,String project,Instant now) {
        // A project link is private metadata. It cannot grant membership or remove the owner's record.
        data.db.query("""
            select t.id,m.project,t.title,t.note,t.due_at,t.closed,t.revision,t.changed_at
            from workbench_personal_todo t left join delivery_member m
              on m.project=t.project and m.account=t.account and m.accepted
            where t.account=? and (?='' or m.project=? or (?='personal' and m.project is null))
            """,r->{
                String due=r.getString(5);
                boolean closed=r.getBoolean(6);
                var rank=TodoPriority.rank(due,"personal",closed,now,WorkbenchTodos.ZONE);
                var detail=new Detail(r.getString(3),r.getString(4),r.getInt(7));
                items.add(new WorkbenchTodos.Item(r.getString(2),r.getString(1),account,"personal",due,
                    rank.level(),closed?"已手动完成":rank.reason(),rank.today(),rank.overdue(),false,closed,false,
                    closed?"已完成":"待处理",1,r.getString(8),null,rank.deadline(),null,detail));
            },account,Objects.toString(project,""),project,project);
    }
}
