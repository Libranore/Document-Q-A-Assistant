package local.workspace.delivery;

import com.fasterxml.jackson.databind.*;
import org.apache.rocketmq.client.producer.DefaultMQProducer;
import org.apache.rocketmq.client.producer.SendStatus;
import org.apache.rocketmq.common.message.Message;
import org.slf4j.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class GitLabTodoEvents {
    static final String TAG="GitLabDutyChanged";
    private static final Logger log=LoggerFactory.getLogger(GitLabTodoEvents.class);
    record Event(String eventId,String type,int contract,String source,int cycle,long occurredAt,String traceId) {}
    private final DeliveryDatabase data;
    private final ObjectMapper json;
    private final boolean local;

    GitLabTodoEvents(DeliveryDatabase data,ObjectMapper json,@Value("${brief.namesrv:}") String namesrv) {
        this.data=data;
        this.json=json;
        local=namesrv.isBlank();
    }

    // The source snapshot and the notification commit together. Only opaque IDs travel over MQ.
    void changed(String source,int cycle,String id) {
        data.db.update("""
            insert into gitlab_todo_outbox(event_id,source_id,cycle,occurred_at) values(?,?,?,?)
            """,id,source,cycle,System.currentTimeMillis());
        if(local) publish("local",event(id));
    }

    private Event event(String id) {
        return data.db.query("select source_id,cycle,occurred_at from gitlab_todo_outbox where event_id=?",
            (r,i)->new Event(id,TAG,1,r.getString(1),r.getInt(2),r.getLong(3),id),id).stream().findFirst().orElse(null);
    }

    void dispatch(DefaultMQProducer producer,String topic) {
        long now=System.currentTimeMillis();
        var pending=data.db.queryForList("""
            select event_id from gitlab_todo_outbox where received_at is null and attempts<8
            and retry_at<=? and lease_until<=? order by occurred_at limit 8
            """,String.class,now,now);
        for(String id:pending) {
            long start=System.currentTimeMillis();
            if(data.db.update("""
                update gitlab_todo_outbox set attempts=attempts+1,lease_until=?
                where event_id=? and received_at is null and attempts<8 and retry_at<=? and lease_until<=?
                """,start+10000,id,start,start)!=1) continue;
            var expected=event(id);
            if(expected==null) continue;
            boolean sent=false;
            try {
                var message=new Message(topic,TAG,id,json.writeValueAsBytes(expected));
                sent=producer.send(message,1500).getSendStatus()==SendStatus.SEND_OK;
            } catch(Exception failure) {
                log.warn("GitLab duty delivery deferred event={} ({})",id,failure.getClass().getSimpleName());
            }
            long end=System.currentTimeMillis();
            data.db.update("""
                update gitlab_todo_outbox set sent_at=?,lease_until=0,
                retry_at=cast(? as bigint)+case when attempts<=2 then 1000 when attempts<=5 then 5000 else 30000 end
                where event_id=? and lease_until=?
                """,sent?end:null,end,id,start+10000);
        }
    }

    void receive(String group,JsonNode packet) {
        data.tx.executeWithoutResult(tx->{
            var expected=event(packet.path("eventId").asText());
            if(expected==null) return; // Source removed since dispatch.
            if(!packet.equals(json.valueToTree(expected))) throw new IllegalArgumentException();
            publish(group,expected);
        });
    }

    private void publish(String group,Event event) {
        if(data.db.update("""
            insert into gitlab_todo_received(consumer_group,event_id) values(?,?) on conflict do nothing
            """,group,event.eventId)==0) return;
        // Never recreate a source, grant access, or release an older version into a newer cycle.
        data.db.update("""
            update workbench_gitlab_cycle set published=true where source_id=? and cycle=? and event_id=?
            """,event.source,event.cycle,event.eventId);
        data.db.update("update gitlab_todo_outbox set received_at=? where event_id=?",System.currentTimeMillis(),event.eventId);
    }
}
