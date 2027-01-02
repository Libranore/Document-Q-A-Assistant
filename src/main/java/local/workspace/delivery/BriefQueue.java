package local.workspace.delivery;

import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import java.util.*;
import java.util.concurrent.*;
import org.apache.rocketmq.client.consumer.DefaultMQPushConsumer;
import org.apache.rocketmq.client.consumer.listener.*;
import org.apache.rocketmq.client.producer.DefaultMQProducer;
import org.apache.rocketmq.client.producer.SendStatus;
import org.apache.rocketmq.common.consumer.ConsumeFromWhere;
import org.apache.rocketmq.common.message.Message;
import org.slf4j.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class BriefQueue {
    private final Logger log=LoggerFactory.getLogger(BriefQueue.class);
    private final DeliveryDatabase data;
    private final ObjectMapper json;
    private final KeywordEvents keywords;
    private final GitLabTodoEvents todos;
    private final NotificationEvents notices;
    private final BriefCache cache;
    private final BatchEvents batches;
    private final EventMonitor monitor;
    private final String namesrv,topic,group;
    private final boolean dispatchPaused;
    private final ScheduledExecutorService sender=Executors.newSingleThreadScheduledExecutor();
    private DefaultMQProducer producer;
    private DefaultMQPushConsumer consumer,keywordConsumer,todoConsumer,noticeConsumer,batchConsumer;

    BriefQueue(EventMonitor monitor,BatchEvents batches,BriefCache cache,DeliveryDatabase data,ObjectMapper json,KeywordEvents keywords,GitLabTodoEvents todos,NotificationEvents notices,@Value("${brief.namesrv:}") String namesrv,
               @Value("${brief.topic:WorkbenchBrief}") String topic,
               @Value("${brief.group:WorkbenchBriefActivation}") String group,
               @Value("${brief.dispatch.paused:false}") boolean dispatchPaused) {
        this.dispatchPaused=dispatchPaused;
        this.monitor=monitor;
        this.data=data;
        this.cache=cache;
        this.batches=batches;
        this.keywords=keywords;
        this.todos=todos;
        this.notices=notices;
        this.json=json;
        this.namesrv=namesrv;
        this.topic=topic;
        this.group=group;
    }

    @PostConstruct void start() {
        if(!namesrv.isBlank()) sender.scheduleWithFixedDelay(this::dispatch,0,500,TimeUnit.MILLISECONDS);
    }

    @PreDestroy synchronized void stop() {
        sender.shutdownNow();
        disconnect();
    }

    private void disconnect() {
        if(batchConsumer!=null) batchConsumer.shutdown();
        batchConsumer=null;
        if(noticeConsumer!=null) noticeConsumer.shutdown();
        noticeConsumer=null;
        if(todoConsumer!=null) todoConsumer.shutdown();
        todoConsumer=null;
        if(keywordConsumer!=null) keywordConsumer.shutdown();
        keywordConsumer=null;
        if(consumer!=null) consumer.shutdown();
        if(producer!=null) producer.shutdown();
        consumer=null;
        producer=null;
    }

    // Startup and reconnect never hold an HTTP request or a JDBC connection.
    private synchronized void connect() throws Exception {
        if(producer!=null || sender.isShutdown()) return;
        try {
            var instance=UUID.randomUUID().toString();
            producer=new DefaultMQProducer("WorkbenchBriefPublisher");
            producer.setNamesrvAddr(namesrv);
            producer.setInstanceName(instance);
            producer.setRetryTimesWhenSendFailed(0);
            producer.setPollNameServerInterval(3000);
            producer.start();
            consumer=new DefaultMQPushConsumer(group);
            subscribe(consumer,group,instance,"BriefRequested");
            String todoGroup=group+"GitLabTodo";
            todoConsumer=new DefaultMQPushConsumer(todoGroup);
            subscribe(todoConsumer,todoGroup,instance,GitLabTodoEvents.TAG);
            String noticeGroup=group+"Notice";
            noticeConsumer=new DefaultMQPushConsumer(noticeGroup);
            subscribe(noticeConsumer,noticeGroup,instance,NotificationEvents.TAG);
            String batchGroup=group+"Batch";
            batchConsumer=new DefaultMQPushConsumer(batchGroup);
            subscribe(batchConsumer,batchGroup,instance,BatchEvents.TAG);
            if(keywords.enabled()) {
                String keywordGroup=group+"Keyword";
                keywordConsumer=new DefaultMQPushConsumer(keywordGroup);
                subscribe(keywordConsumer,keywordGroup,instance,KeywordEvents.TAG);
            }
        } catch(Exception failure) {
            disconnect();
            throw failure;
        }
    }

    private void subscribe(DefaultMQPushConsumer consumer,String group,String instance,String tag) throws Exception {
        consumer.setNamesrvAddr(namesrv);
        consumer.setInstanceName(instance);
        consumer.setPollNameServerInterval(3000);
        consumer.setConsumeFromWhere(ConsumeFromWhere.CONSUME_FROM_FIRST_OFFSET);
        consumer.setConsumeThreadMin(1);
        consumer.setConsumeThreadMax(2);
        consumer.setMaxReconsumeTimes(5);
        consumer.subscribe(topic,tag);
        consumer.registerMessageListener((MessageListenerConcurrently)(messages,context)->{
            for(var message:messages) {
                String id=message.getKeys();
                try {
                    var packet=json.readTree(message.getBody());
                    if(EventMonitor.valid(packet.path("eventId").asText())) id=packet.path("eventId").asText();
                    consume(tag,group,packet);
                } catch(Exception failure) {
                    monitor.delivery(id,group,false,message.getReconsumeTimes()>=5);
                    log.warn("Event redelivery group={} msg={} attempt={} reason={}",group,
                        message.getMsgId(),message.getReconsumeTimes(),failure.getClass().getSimpleName());
                    return ConsumeConcurrentlyStatus.RECONSUME_LATER;
                }
            }
            return ConsumeConcurrentlyStatus.CONSUME_SUCCESS;
        });
        consumer.start();
    }

    record Event(String eventId,String type,int contract,String jobId,long occurredAt,String traceId) {}
    Event event(String id) {
        return data.db.query("""
            select event_id,event_type,contract,job_id,occurred_at,trace_id from brief_outbox where event_id=?
            """,(r,i)->new Event(r.getString(1),r.getString(2),r.getInt(3),r.getString(4),r.getLong(5),r.getString(6)),id)
            .stream().findFirst().orElse(null);
    }

    private void dispatch() {
        try {
            // Keep consumers online for in-flight messages. Leave unsent rows and their retry budgets intact.
            if(dispatchPaused) {
                connect();
                return;
            }
            long now=System.currentTimeMillis();
            // A missing activation after broker retries must not leave the current target pending forever.
            data.db.update("""
                update brief_job set state='dead' where state='pending' and not cancelled and exists (
                    select 1 from brief_outbox o where o.job_id=brief_job.job_id and
                    ((o.sent_at is null and o.attempts>=8 and o.lease_until<=?) or o.sent_at<=?))
                """,now,now-TimeUnit.MINUTES.toMillis(10));
            connect();
            var pending=data.db.queryForList("""
                select event_id from brief_outbox o where sent_at is null and attempts<8 and retry_at<=? and lease_until<=?
                and exists (select 1 from brief_job j where j.job_id=o.job_id and not j.cancelled)
                order by occurred_at limit 4
                """,String.class,now,now);
            for(String id:pending) send(id);
            keywords.dispatch(producer,topic);
            notices.dispatch(producer,topic);
            todos.dispatch(producer,topic);
            batches.dispatch(producer,topic);
        } catch(Exception failure) {
            log.warn("Brief dispatcher unavailable ({})",failure.getClass().getSimpleName());
        }
    }

    private void send(String id) {
        String lease=UUID.randomUUID().toString();
        long now=System.currentTimeMillis();
        if(data.db.update("""
            update brief_outbox set lease_id=?,lease_until=?,attempts=attempts+1
            where event_id=? and sent_at is null and attempts<8 and retry_at<=? and lease_until<=?
            """,lease,now+10000,id,now,now)!=1) return;
        var event=event(id);
        boolean sent=false;
        try {
            var message=new Message(topic,event.type,id,json.writeValueAsBytes(event));
            sent=producer.send(message,3000).getSendStatus()==SendStatus.SEND_OK;
        } catch(Exception failure) {
            log.warn("Brief delivery deferred event={} trace={} ({})",id,event.traceId,failure.getClass().getSimpleName());
        }
        long finished=System.currentTimeMillis();
        data.db.update("""
            update brief_outbox set sent_at=?,lease_id=null,lease_until=0,
                retry_at=cast(? as bigint) + case when attempts<=2 then 1000 when attempts<=5 then 5000 else 30000 end
            where event_id=? and lease_id=? and lease_until>?
            """,sent?finished:null,finished,id,lease,finished);
    }

    void consume(String tag,String group,com.fasterxml.jackson.databind.JsonNode packet) {
        data.tx.executeWithoutResult(tx->{
            switch(tag) {
                case KeywordEvents.TAG -> keywords.receive(group,packet);
                case GitLabTodoEvents.TAG -> todos.receive(group,packet);
                case NotificationEvents.TAG -> notices.receive(group,packet);
                case BatchEvents.TAG -> batches.receive(group,packet);
                case "BriefRequested" -> receive(packet);
                default -> throw new IllegalArgumentException();
            }
            monitor.delivery(packet.path("eventId").asText(),group,true,false);
        });
    }

    private void receive(com.fasterxml.jackson.databind.JsonNode packet) {
        String id=packet.path("eventId").asText();
        data.tx.executeWithoutResult(tx->{
            var expected=event(id);
            if(expected==null || expected.contract!=1 || !"BriefRequested".equals(expected.type)
                || !packet.equals(json.valueToTree(expected))) throw new IllegalArgumentException();
            cache.activated(expected.jobId);
            if(data.db.update("""
                insert into brief_received(consumer_group,event_id,received_at) values(?,?,?) on conflict do nothing
                """,group,id,System.currentTimeMillis())==0) return;
            data.db.update("""
                update brief_job set state='ready' where job_id=? and state='pending' and not cancelled
                """,expected.jobId);
        });
    }
}
