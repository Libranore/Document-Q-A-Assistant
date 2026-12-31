package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import java.time.Instant;
import java.time.ZoneId;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@RequestMapping("/api/workbench/notifications")
@ConditionalOnProperty(name="delivery.jdbc-url")
class Notifications {
    private final DeliveryDatabase data;
    private final RepositorySync sync;
    private final GitLabTodos gitlab;

    Notifications(DeliveryDatabase data,RepositorySync sync,GitLabTodos gitlab) {
        this.gitlab=gitlab;
        this.data=data;
        this.sync=sync;
    }

    record Item(List<String> ids,String project,String task,String level,String title,Instant at,boolean read,GitLabTodos.Link gitlab) {}
    record Page(int unread,List<Item> items,String nextCursor) {}
    record Selection(Set<String> ids) {}

    private Map<String,GitLabTodos.Link> links(String account) {
        var duties=new ArrayList<WorkbenchTodos.Item>();
        gitlab.append(duties,account,null,Instant.now(),ZoneId.of("Asia/Shanghai"));
        var result=new HashMap<String,GitLabTodos.Link>();
        for(var duty:duties) if(!duty.closed())
            result.put(duty.task()+"/"+duty.cycle(),duty.gitlab());
        return result;
    }

    private List<Item> visible(String account) {
        var access=DutyCycles.authorized(data,sync,account);
        var links=links(account);
        var groups=new ArrayList<Item>();
        var latest=new HashMap<String,Integer>();
        data.db.query("""
            select n.event_id,n.project,n.source_id,n.kind,n.action,n.occurred_at,n.read_at,
                n.access_key,n.source_ids,n.business_key
            from workbench_notice n join delivery_member m on m.project=n.project and m.account=n.account and m.accepted
            left join delivery_task t on t.id=n.source_id and t.project=n.project
            left join delivery_duty d on d.task=t.id
            where n.account=? and n.received_at is not null and (
                (n.kind in ('owner','report') and t.owner_account=n.account)
                or (n.kind='duty' and d.assignee=n.account)
                or n.kind in ('vacant','gitlab'))
            order by n.occurred_at desc,n.event_id desc
            """,r->{
                String id=r.getString(1),project=r.getString(2),task=r.getString(3),kind=r.getString(4),action=r.getString(5);
                String key=r.getString(8);
                if(key!=null && !key.equals(DutyCycles.access(access.get(project),r.getString(9)))) return;
                var link=links.get(task+"/"+r.getString(10));
                if(kind.equals("gitlab") && link==null) return;
                Instant at=Instant.ofEpochMilli(r.getLong(6));
                boolean read=r.getObject(7)!=null;
                String bucket=task+"/"+kind;
                Integer index=latest.get(bucket);
                if(index!=null && !groups.get(index).at.isAfter(at.plusSeconds(300))) {
                    Item first=groups.get(index);
                    first.ids.add(id);
                    if(!read && first.read) groups.set(index,new Item(first.ids,project,task,first.level,first.title,first.at,false,first.gitlab));
                    return;
                }
                String title=switch(action) {
                    case "issue" -> "你有新的 Issue 指派";
                    case "review" -> "你有新的 MR 审阅请求";
                    case "follow" -> "你有待处理的 MR";
                    case "assign" -> "你有新的补证任务";
                    case "deadline" -> "补证期限有调整";
                    case "transfer" -> "你已接手交付任务";
                    case "vacant" -> "成员已离开，交付职责待重新分配";
                    case "failure" -> "交付测试失败";
                    case "due" -> "交付已到期，阻塞尚未解除";
                    case "conflict" -> "交付证据冲突";
                    case "confirm" -> "交付待正式确认";
                    default -> "交付待补齐依据";
                };
                String level=Set.of("failure","conflict","due").contains(action)?"urgent":"important";
                latest.put(bucket,groups.size());
                groups.add(new Item(new ArrayList<>(List.of(id)),project,task,level,title,at,read,link));
            },account);
        if(!access.equals(DutyCycles.authorized(data,sync,account)) || !links.equals(links(account))) throw new ResponseStatusException(CONFLICT);
        return groups;
    }

    @GetMapping
    Page list(@RequestParam(required=false) String cursor,@RequestParam(defaultValue="false") boolean unreadOnly,
              HttpServletRequest request) {
        var items=visible(Accounts.current(request));
        int unread=(int)items.stream().filter(i->!i.read).count();
        if(unreadOnly) items.removeIf(Item::read);
        int start=0;
        if(cursor!=null) {
            while(start<items.size() && !items.get(start).ids.get(0).equals(cursor)) start++;
            if(start==items.size()) throw new ResponseStatusException(CONFLICT);
            start++;
        }
        int end=Math.min(start+20,items.size());
        return new Page(unread,items.subList(start,end),end<items.size()?items.get(end-1).ids.get(0):null);
    }

    // Read exactly the events the client saw, even if a new one joins the same group.
    @PostMapping("/read")
    Map<String,Integer> mark(@RequestBody Selection input,HttpServletRequest request) {
        var ids=input.ids;
        if(ids==null || ids.isEmpty() || ids.contains(null)) throw new ResponseStatusException(BAD_REQUEST);
        String account=Accounts.current(request);
        return data.tx.execute(tx->{
            var allowed=new HashSet<String>();
            for(var item:visible(account)) allowed.addAll(item.ids);
            if(!allowed.containsAll(ids)) throw new ResponseStatusException(NOT_FOUND);
            int changed=0;
            long now=System.currentTimeMillis();
            for(String id:new TreeSet<>(ids)) changed+=data.db.update("""
                update workbench_notice set read_at=? where account=? and event_id=? and read_at is null
                """,now,account,id);
            GitLabReadGuard.requireCurrent(request,sync.personal,account);
            return Map.of("changed",changed);
        });
    }
}
