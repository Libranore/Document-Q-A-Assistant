package local.workspace.delivery;

import com.fasterxml.jackson.databind.*;
import java.util.UUID;
import org.apache.rocketmq.client.producer.DefaultMQProducer;
import org.apache.rocketmq.client.producer.SendStatus;
import org.apache.rocketmq.common.message.Message;
import org.slf4j.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class BatchEvents {
    static final String TAG="BatchRequested";
    private final Logger log=LoggerFactory.getLogger(BatchEvents.class);
    private final DeliveryDatabase data;
    private final ObjectMapper json;

    BatchEvents(DeliveryDatabase data,ObjectMapper json) {
        this.data=data;
        this.json=json;
    }

    record Event(String eventId,String type,int contract,String jobId,long occurredAt,String traceId) {}

    private Event event(String id) {
        return data.db.queryForObject("select job_id,requested_at from work_batch where event_id=?",
            (r,i)->new Event(id,TAG,1,r.getString(1),r.getLong(2),r.getString(1)),id);
    }

    void dispatch(DefaultMQProducer producer,String topic) {
        long now=System.currentTimeMillis();
        var due=data.db.queryForList("""
            select event_id from work_batch where state='pending' and sent_at is null and attempts<8
            and retry_at<=? and send_until<=? order by requested_at limit 4
            """,String.class,now,now);
        for(var id:due) {
            String lease=UUID.randomUUID().toString();
            long start=System.currentTimeMillis();
            if(data.db.update("""
                update work_batch set send_id=?,send_until=?,attempts=attempts+1 where event_id=?
                and state='pending' and sent_at is null and attempts<8 and retry_at<=? and send_until<=?
                """,lease,start+10000,id,start,start)!=1) continue;
            boolean sent=false;
            try {
                var message=new Message(topic,TAG,id,json.writeValueAsBytes(event(id)));
                sent=producer.send(message,2000).getSendStatus()==SendStatus.SEND_OK;
            } catch(Exception failure) {
                log.warn("Batch dispatch deferred event={} ({})",id,failure.getClass().getSimpleName());
            }
            long end=System.currentTimeMillis();
            data.db.update("""
                update work_batch set sent_at=?,send_id=null,send_until=0,
                retry_at=cast(? as bigint)+case when attempts<=2 then 1000 when attempts<=5 then 5000 else 30000 end
                where event_id=? and send_id=? and send_until>?
                """,sent?end:null,end,id,lease,end);
        }
    }

    void receive(String group,JsonNode message) {
        String id=message.path("eventId").asText();
        data.tx.executeWithoutResult(tx->{
            if(!message.equals(json.valueToTree(event(id)))) throw new IllegalArgumentException();
            if(data.db.update("""
                insert into work_batch_received(consumer_group,event_id,received_at) values(?,?,?) on conflict do nothing
                """,group,id,System.currentTimeMillis())==1)
                data.db.update("update work_batch set state='ready' where event_id=? and state='pending'",id);
        });
    }
}
