package local.workspace.delivery;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.*;
import org.apache.rocketmq.client.producer.DefaultMQProducer;
import org.apache.rocketmq.client.producer.SendStatus;
import org.apache.rocketmq.common.message.Message;
import org.slf4j.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
final class KeywordEvents {
    static final String TAG="KeywordChanged";
    record Event(String eventId,String type,int contract,String document,int version,long generation) {}
    private record Pending(Event event,String project) {}
    private static final Logger log=LoggerFactory.getLogger(KeywordEvents.class);
    private final DeliveryDatabase data;
    private final KeywordIndex index;
    private final ObjectMapper json;

    KeywordEvents(DeliveryDatabase data,KeywordIndex index,ObjectMapper json) {
        this.data=data;this.index=index;this.json=json;
    }

    // Called under the source document lock, in the publishing transaction.
    void changed(String project,String document,int version) {
        long generation=data.db.queryForObject("""
            select coalesce(max(generation),0)+1 from keyword_outbox where document=? and version_number=?
            """,Long.class,document,version);
        data.db.update("update keyword_outbox set obsolete=true where document=? and version_number=? and not obsolete",
            document,version);
        data.db.update("""
            insert into keyword_outbox(event_id,project,document,version_number,generation,occurred_at) values(?,?,?,?,?,?)
            """,UUID.randomUUID().toString(),project,document,version,generation,System.currentTimeMillis());
    }

    private Optional<Pending> pending(String id) {
        return data.db.query("""
            select document,version_number,generation,project from keyword_outbox
            where event_id=? and not obsolete and received_at is null
            """,(r,i)->new Pending(new Event(id,TAG,1,r.getString(1),r.getInt(2),r.getLong(3)),r.getString(4)),id)
            .stream().findFirst();
    }

    void dispatch(DefaultMQProducer producer,String topic) {
        if(!index.enabled()) return;
        long now=System.currentTimeMillis();
        var due=data.db.queryForList("""
            select event_id from keyword_outbox where not obsolete and received_at is null and attempts<8
                and retry_at<=? and lease_until<=? order by occurred_at limit 4
            """,String.class,now,now);
        for(var id:due) {
            String lease=UUID.randomUUID().toString();
            long start=System.currentTimeMillis();
            if(data.db.update("""
                update keyword_outbox set lease_id=?,lease_until=?,attempts=attempts+1
                where event_id=? and not obsolete and received_at is null and attempts<8 and retry_at<=? and lease_until<=?
                """,lease,start+10000,id,start,start)!=1) continue;
            var row=pending(id);
            if(row.isEmpty()) continue;
            boolean sent=false;
            try {
                var message=new Message(topic,TAG,id,json.writeValueAsBytes(row.get().event));
                sent=producer.send(message,1500).getSendStatus()==SendStatus.SEND_OK;
            } catch(Exception failure) {
                log.warn("Keyword delivery deferred event={} ({})",id,failure.getClass().getSimpleName());
            }
            long end=System.currentTimeMillis();
            // Retry a lost acknowledgement as well as a lost message. The consumer and ES are idempotent.
            data.db.update("""
                update keyword_outbox set sent_at=?,lease_id=null,lease_until=0,
                retry_at=cast(? as bigint)+case when attempts<=2 then 1000 when attempts<=5 then 5000 else 30000 end
                where event_id=? and lease_id=? and lease_until>?
                """,sent?end:null,sent?end+60000:end,id,lease,end);
        }
    }

    void receive(JsonNode packet) throws Exception {
        String id=packet.path("eventId").asText();
        var current=pending(id);
        if(current.isEmpty()) return; // Replayed or superseded.
        var row=current.get();
        if(!packet.equals(json.readTree(json.writeValueAsBytes(row.event)))) throw new IllegalArgumentException();
        var event=row.event;
        var source=data.db.queryForList("""
            select v.body from delivery_document d join delivery_document_version v on d.id=v.document
            where d.project=? and d.id=? and v.number=? and not v.withdrawn
            """,String.class,row.project,event.document,event.version);
        if(pending(id).isEmpty()) return;
        index.replace(row.project,event,source.isEmpty()?null:source.get(0));
        data.db.update("""
            update keyword_outbox set received_at=? where event_id=? and not obsolete and received_at is null
            """,System.currentTimeMillis(),id);
    }
}
