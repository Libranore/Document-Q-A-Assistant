package local.workspace.delivery;

import com.fasterxml.jackson.databind.*;
import org.apache.rocketmq.client.producer.DefaultMQProducer;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class GitLabTodoEvents {
    static final String TAG="GitLabDutyChanged";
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
        WorkbenchOutbox.DUTIES.dispatch(data,json,producer,topic,TAG,this::event);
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
