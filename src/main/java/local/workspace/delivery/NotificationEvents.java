package local.workspace.delivery;

import java.time.Instant;
import java.time.ZoneId;
import java.util.UUID;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.rocketmq.client.producer.DefaultMQProducer;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class NotificationEvents {
    static final String TAG="WorkbenchNotice";
    record Event(String eventId,String type,int contract,long occurredAt,String traceId) {}
    private final DeliveryDatabase data;
    private final ObjectMapper json;
    private final boolean local;

    NotificationEvents(DeliveryDatabase data,ObjectMapper json,@Value("${brief.namesrv:}") String namesrv) {
        this.data=data;
        this.json=json;
        local=namesrv.isBlank();
    }

    void dispatch(DefaultMQProducer producer,String topic) {
        WorkbenchOutbox.NOTICES.dispatch(data,json,producer,topic,TAG,this::event);
    }

    private Event event(String id) {
        return data.db.query("select occurred_at from workbench_notice where event_id=?",
            (r,i)->new Event(id,TAG,1,r.getLong(1),id),id).stream().findFirst().orElse(null);
    }

    void receive(String group,JsonNode packet) {
        data.tx.executeWithoutResult(tx->{
            String id=packet.path("eventId").asText();
            var expected=event(id);
            if(expected==null) return; // Membership removed while the event was in transit.
            if(!packet.equals(json.valueToTree(expected))) throw new IllegalArgumentException();
            if(data.db.update("""
                insert into notice_received(consumer_group,event_id)
                select ?,event_id from workbench_notice where event_id=? on conflict do nothing
                """,group,id)==0) return;
            data.db.update("update workbench_notice set received_at=? where event_id=? and received_at is null",
                System.currentTimeMillis(),id);
        });
    }

    // Inside the task transaction. No report text or credentials are copied into the inbox.
    void report(String project,DeliveryTasks.View view) {
        if(view.snapshots().isEmpty() || !view.latest().fullyVisible()) return;
        data.db.query("""
            select action,access_key,source_ids from delivery_duty_cycle
            where task=? and checked_by=? and access_key<>'' and cycle=(select max(cycle) from delivery_duty_cycle where task=?)
            """,r->{
                boolean added=enqueue(project,view.owner(),view.id(),"report",r.getString(1),
                    view.reading().responsibilityVersion()+"/"+view.latest().revision(),r.getString(2),r.getString(3));
                if(added && view.latest().revision()>1)
                    watched(project,"task",view.id(),"revision/"+view.latest().revision(),view.owner());
            },view.id(),view.owner(),view.id());
        deadline(project,view.id());
    }

    // Recheck on a plan change and during normal report reconciliation across a day boundary.
    void deadline(String project,String task) {
        data.db.query("""
            select t.owner_account,t.responsibility_version,d.due_at,d.plan_version,c.cycle,c.access_key,c.source_ids
            from delivery_task t join delivery_duty d on d.task=t.id
            join delivery_member m on m.project=t.project and m.account=t.owner_account and m.accepted
            join delivery_duty_cycle c on c.task=t.id and c.checked_by=t.owner_account
            where t.id=? and d.due_at is not null and c.action='blocked' and c.access_key<>''
              and c.cycle=(select max(cycle) from delivery_duty_cycle where task=t.id)
            """,r->{
                var timing=TodoPriority.rank(r.getString(3),"blocked",false,Instant.now(),ZoneId.of("Asia/Shanghai"));
                if(timing.today() || timing.overdue()) enqueue(project,r.getString(1),task,"report","due",
                    "due/"+r.getInt(2)+"/"+r.getInt(4)+"/"+r.getInt(5),r.getString(6),r.getString(7));
            },task);
    }

    void assigned(String project,String task,String account,int version,boolean assigned) {
        enqueue(project,account,task,"duty",assigned?"assign":"deadline",String.valueOf(version),null,null);
    }

    void transfer(String project,String task,String account,int term) {
        enqueue(project,account,task,"owner","transfer",String.valueOf(term),null,null);
    }

    void removed(String project,String member,String creator) {
        data.db.query("""
            select t.id from delivery_task t left join delivery_duty d on d.task=t.id
            where t.project=? and (t.owner_account=? or d.assignee=?) and t.draft_version is null
            and not t.completed and t.cancellation_reason is null
            """,r->{
                enqueue(project,creator,r.getString(1),"vacant","vacant",UUID.randomUUID().toString(),null,null);
            },project,member,member);
    }

    void gitlab(String project,String account,String source,int cycle,String role) {
        enqueue(project,account,source,"gitlab",role,String.valueOf(cycle),null,null);
    }

    // A GitLab source belongs to exactly one user's grant, including in project subscriptions.
    void issue(String project,String account,String source,String version) {
        if(!data.db.queryForList("""
            select source_id from workbench_follow where project=? and account=?
            and (kind='project' or (kind='issue' and source_id=?))
            """,String.class,project,account,source).isEmpty())
            enqueue(project,account,source,"watch","issue",version,null,null);
    }

    // Fan out inside the business transaction. A notice contains no private source text.
    void watched(String project,String kind,String source,String version,String responsible) {
        var audience=data.db.queryForList("""
            select distinct f.account from workbench_follow f
            join delivery_member m on m.project=f.project and m.account=f.account and m.accepted
            where f.project=? and (f.kind='project' or (f.kind=? and f.source_id=?))
            """,String.class,project,kind,source);
        for(String account:audience) if(!account.equals(responsible))
            enqueue(project,account,source,"watch",kind,version,null,null);
    }

    private boolean enqueue(String project,String account,String source,String kind,String action,
                         String version,String access,String ids) {
        long now=System.currentTimeMillis();
        return data.db.update("""
            insert into workbench_notice(event_id,project,account,source_id,kind,action,business_key,
                access_key,source_ids,occurred_at,received_at) values(?,?,?,?,?,?,?,?,?,?,?) on conflict do nothing
            """,UUID.randomUUID().toString(),project,account,source,kind,action,version,access,ids,now,local?now:null)==1;
    }
}
