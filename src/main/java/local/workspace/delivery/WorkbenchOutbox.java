package local.workspace.delivery;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.function.Function;
import org.apache.rocketmq.client.producer.DefaultMQProducer;
import org.apache.rocketmq.client.producer.SendStatus;
import org.apache.rocketmq.common.message.Message;
import org.slf4j.*;

// Both projections retry until consumption, not just a successful send.
enum WorkbenchOutbox {
    DUTIES("gitlab_todo_outbox"), NOTICES("workbench_notice");

    private static final Logger log=LoggerFactory.getLogger(WorkbenchOutbox.class);
    private final String table;
    WorkbenchOutbox(String table) {this.table=table;}

    void dispatch(DeliveryDatabase data,ObjectMapper json,DefaultMQProducer producer,String topic,
                  String tag,Function<String,Object> event) {
        long now=System.currentTimeMillis();
        var pending=data.db.queryForList("""
            select event_id from %s where received_at is null and attempts<8
            and retry_at<=? and lease_until<=? order by occurred_at limit 8
            """.formatted(table),String.class,now,now);
        for(String id:pending) {
            long start=System.currentTimeMillis();
            if(data.db.update("""
                update %s set attempts=attempts+1,lease_until=?
                where event_id=? and received_at is null and attempts<8 and retry_at<=? and lease_until<=?
                """.formatted(table),start+10000,id,start,start)!=1) continue;
            var expected=event.apply(id);
            if(expected==null) continue;
            boolean sent=false;
            try {
                var message=new Message(topic,tag,id,json.writeValueAsBytes(expected));
                sent=producer.send(message,1500).getSendStatus()==SendStatus.SEND_OK;
            } catch(Exception failure) {
                log.warn("Delivery deferred tag={} event={} ({})",tag,id,failure.getClass().getSimpleName());
            }
            long end=System.currentTimeMillis();
            data.db.update("""
                update %s set sent_at=?,lease_until=0,
                retry_at=cast(? as bigint)+case when attempts<=2 then 1000 when attempts<=5 then 5000 else 30000 end
                where event_id=? and lease_until=?
                """.formatted(table),sent?end:null,end,id,start+10000);
        }
    }
}
