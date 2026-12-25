package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import static local.workspace.delivery.DeliveryTasks.*;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
class Responsibility {
    private final DeliveryDatabase data;
    private final PrivateProjects projects;

    Responsibility(DeliveryDatabase data,PrivateProjects projects) {
        this.data=data;
        this.projects=projects;
    }
    record Item(String id,String owner,int version,Status state,boolean unassigned,
                boolean canCancel,List<Event> history) {}
    record Result(List<String> candidates,Collection<Item> items) {}

    // Only shared responsibility facts. Reading this panel never opens a report.
    @GetMapping("/api/workbench/projects/{project}/responsibility")
    Result read(@PathVariable String project,HttpServletRequest request) {
        String account=Accounts.current(request);
        boolean creator=projects.require(project,account).creator().equals(account);
        var candidates=creator?data.db.queryForList("""
            select account from delivery_member where project=? and accepted=true order by account
            """,String.class,project):List.<String>of();
        var items=new LinkedHashMap<String,Item>();
        data.db.query("""
            select t.id,t.owner_account,t.responsibility_version,t.completed,t.cancellation_reason,
              m.account is null,e.action,e.actor,e.assignee,e.occurred,
              lag(e.assignee) over(partition by t.id order by e.seq)
            from delivery_task t left join delivery_member m
              on m.project=t.project and m.account=t.owner_account and m.accepted=true
            left join delivery_task_event e on e.task=t.id
            where t.project=? and t.draft_version is null
            order by t.completed,t.cancellation_reason is not null,m.account is not null,t.id,e.seq
            """,r->{
                String id=r.getString(1),owner=r.getString(2),reason=r.getString(5);
                var state=DeliveryTasks.state(r.getBoolean(4),null,reason!=null);
                boolean open=state==Status.IN_PROGRESS;
                var item=new Item(id,owner,r.getInt(3),state,creator && open && r.getBoolean(6),
                    open && (creator || owner.equals(account)),new ArrayList<>());
                items.putIfAbsent(id,item);
                String action=r.getString(7);
                if(action!=null) items.get(id).history.add(new Event(action,r.getString(8),r.getString(9),
                    r.getString(10),"取消".equals(action)?reason:null,"转交".equals(action)?r.getString(11):null));
            },project);
        projects.require(project,Accounts.current(request));
        return new Result(candidates,items.values());
    }
}
