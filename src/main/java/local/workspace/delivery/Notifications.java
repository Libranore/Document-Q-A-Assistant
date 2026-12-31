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

    record Item(List<String> ids,String project,String task,String level,String title,Instant at,boolean read,GitLabTodos.Link gitlab,Follows.Target target,boolean snoozed) {}
    record Page(int unread,int snoozed,List<Item> items,String nextCursor) {}
    record Selection(Set<String> ids) {}

    private Map<String,GitLabTodos.Link> links(String account) {
        var duties=new ArrayList<WorkbenchTodos.Item>();
        gitlab.append(duties,account,null,Instant.now(),ZoneId.of("Asia/Shanghai"));
        var result=new HashMap<String,GitLabTodos.Link>();
        for(var duty:duties) if(!duty.closed())
            result.put(duty.task()+"/"+duty.cycle(),duty.gitlab());
        for(var issue:gitlab.readableIssues(account)) result.put(issue.id(),issue.link());
        return result;
    }

    List<Item> visible(String account) {
        long now=System.currentTimeMillis();
        var access=DutyCycles.authorized(data,sync,account);
        var links=links(account);
        var groups=new ArrayList<Item>();
        var latest=new HashMap<String,Integer>();
        data.db.query("""
            select n.event_id,n.project,n.source_id,n.kind,n.action,n.occurred_at,n.read_at,
                n.access_key,n.source_ids,n.business_key,v.filename,v.number,n.snoozed_until
            from workbench_notice n join delivery_member m on m.project=n.project and m.account=n.account and m.accepted
            left join delivery_task t on t.id=n.source_id and t.project=n.project
            left join delivery_duty d on d.task=t.id
            left join delivery_document_version v on n.action='document' and v.document=n.source_id
                and cast(v.number as varchar(16))=n.business_key and not v.withdrawn and v.published<=current_timestamp
            where n.account=? and n.received_at is not null and (
                (n.kind in ('owner','report') and t.owner_account=n.account)
                or (n.kind='duty' and d.assignee=n.account)
                or (n.kind='watch' and (n.action<>'document' or v.document is not null)
                    and exists (select 1 from workbench_follow f where f.account=n.account and f.project=n.project
                        and (f.kind='project' or (f.kind=n.action and f.source_id=n.source_id))))
                or n.kind in ('vacant','gitlab'))
            order by n.occurred_at desc,n.event_id desc
            """,r->{
                String id=r.getString(1),project=r.getString(2),task=r.getString(3),kind=r.getString(4),action=r.getString(5);
                String key=r.getString(8);
                if(key!=null && !key.equals(DutyCycles.access(access.get(project),r.getString(9)))) return;
                boolean issue=kind.equals("watch") && action.equals("issue");
                var link=links.get(issue?task:task+"/"+r.getString(10));
                if((kind.equals("gitlab") || issue) && link==null) return;
                Instant at=Instant.ofEpochMilli(r.getLong(6));
                boolean read=r.getObject(7)!=null;
                boolean snoozed=r.getLong(13)>now;
                String bucket=task+"/"+kind+"/"+snoozed;
                Integer index=latest.get(bucket);
                if(index!=null && !groups.get(index).at.isAfter(at.plusSeconds(300))) {
                    Item first=groups.get(index);
                    first.ids.add(id);
                    if(!read && first.read) groups.set(index,new Item(first.ids,project,task,first.level,first.title,first.at,false,first.gitlab,first.target,snoozed));
                    return;
                }
                String title=switch(action) {
                    case "task" -> "关注的交付任务有更新";
                    case "project" -> "关注的项目已更名";
                    case "document" -> r.getString(11)+" · V"+r.getInt(12)+" 已发布";
                    case "issue" -> issue?"关注的需求有更新":"你有新的 Issue 指派";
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
                Follows.Target target=null;
                if(kind.equals("watch")) {
                    target=new Follows.Target(action,task,r.getInt(12));
                    level="watch";
                }
                latest.put(bucket,groups.size());
                groups.add(new Item(new ArrayList<>(List.of(id)),project,task,level,title,at,read,link,target,snoozed));
            },account);
        if(!access.equals(DutyCycles.authorized(data,sync,account)) || !links.equals(links(account))) throw new ResponseStatusException(CONFLICT);
        return groups;
    }

    @GetMapping
    Page list(@RequestParam(required=false) String cursor,@RequestParam(defaultValue="false") boolean unreadOnly,
              @RequestParam(defaultValue="false") boolean snoozedOnly,HttpServletRequest request) {
        var items=visible(Accounts.current(request));
        int unread=(int)items.stream().filter(i->!i.read && !i.snoozed).count();
        int snoozed=(int)items.stream().filter(Item::snoozed).count();
        items.removeIf(i->i.snoozed!=snoozedOnly);
        if(unreadOnly) items.removeIf(Item::read);
        int start=0;
        if(cursor!=null) {
            while(start<items.size() && !items.get(start).ids.get(0).equals(cursor)) start++;
            if(start==items.size()) throw new ResponseStatusException(CONFLICT);
            start++;
        }
        int end=Math.min(start+20,items.size());
        return new Page(unread,snoozed,items.subList(start,end),end<items.size()?items.get(end-1).ids.get(0):null);
    }

    // Read exactly the events the client saw, even if a new one joins the same group.
    @PostMapping("/read")
    Map<String,Integer> mark(@RequestBody Selection input,HttpServletRequest request) {
        return update(input,request,"read");
    }

    @PostMapping("/snooze")
    Map<String,Integer> snooze(@RequestBody Selection input,HttpServletRequest request) {
        return update(input,request,"snooze");
    }

    @PostMapping("/restore")
    Map<String,Integer> restore(@RequestBody Selection input,HttpServletRequest request) {
        return update(input,request,"restore");
    }

    private Map<String,Integer> update(Selection input,HttpServletRequest request,String action) {
        var ids=input.ids;
        if(ids==null || ids.isEmpty() || ids.contains(null)) throw new ResponseStatusException(BAD_REQUEST);
        String account=Accounts.current(request);
        return data.tx.execute(tx->{
            var allowed=new HashSet<String>();
            for(var item:visible(account)) allowed.addAll(item.ids);
            if(!allowed.containsAll(ids)) throw new ResponseStatusException(NOT_FOUND);
            int changed=0;
            long now=System.currentTimeMillis();
            for(String id:new TreeSet<>(ids)) {
                if(action.equals("read")) changed+=data.db.update("""
                    update workbench_notice set read_at=? where account=? and event_id=? and read_at is null
                    and (snoozed_until is null or snoozed_until<=?)
                    """,now,account,id,now);
                else if(action.equals("snooze")) changed+=data.db.update("""
                    update workbench_notice set snoozed_until=?,read_at=null where account=? and event_id=?
                    and (snoozed_until is null or snoozed_until<=?)
                    """,now+3_600_000,account,id,now);
                else changed+=data.db.update("""
                    update workbench_notice set snoozed_until=null where account=? and event_id=? and snoozed_until is not null
                    """,account,id);
            }
            GitLabReadGuard.requireCurrent(request,sync.personal,account);
            return Map.of("changed",changed);
        });
    }
}
