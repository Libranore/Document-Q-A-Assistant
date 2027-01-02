package local.workspace.delivery;

import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class EventMonitor {
    private final DeliveryDatabase data;
    EventMonitor(DeliveryDatabase data) { this.data=data; }

    // Only store IDs issued by the application, never broker-supplied text or bodies.
    static boolean valid(String id) {
        return id!=null && id.matches("[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}(?::[0-9]{1,10}:[0-9]{1,19})?");
    }

    void delivery(String id,String group,boolean success,boolean exhausted) {
        if(!valid(id)) return;
        data.db.update("insert into event_delivery_stats(event_id) values(?) on conflict do nothing",id);
        data.db.update("""
            update event_delivery_stats set consumer_group=?,receipts=receipts+?,failures=failures+?,
                exhausted=case when ? then false when ? then true else exhausted end where event_id=?
            """,group,success?1:0,success?0:1,success,exhausted,id);
    }

    record Row(String eventId,String type,String traceId,String jobId,String phase,String jobState,String group,
               long ageMs,Long waitingMs,Long leaseUntil,Long visibleDelayMs,int sendAttempts,long consumptionFailures,
               int workRetries,long duplicateCount,boolean deadLetter) {}
    record Audit(String eventId,String traceId,long decidedAt,String outcome) {}
    record Report(long pending,long oldestPendingMs,long awaitingConsumer,long waiting,long running,
                  long expiredLeases,long sendExhausted,long deadLetters,long duplicates,boolean truncated,List<Row> items,List<Audit> audit) {}

    Report report(String event,String type,String trace,String job,String phase) {
        long now=System.currentTimeMillis();
        StringBuilder filter=new StringBuilder(" where 1=1");
        var args=new ArrayList<String>();
        if(event!=null) {filter.append(" and e.event_id=?");args.add(event);}
        if(type!=null) {filter.append(" and e.event_type=?");args.add(type);}
        if(trace!=null) {filter.append(" and e.trace_id=?");args.add(trace);}
        if(job!=null) {filter.append(" and e.job_id=?");args.add(job);}
        var items=new ArrayList<Row>();
        var totals=new Totals();
        data.db.query("""
            select e.*,s.consumer_group,s.receipts,s.failures,s.exhausted
            from event_operations e left join event_delivery_stats s on s.event_id=e.event_id
            """+filter+" order by e.occurred_at desc,e.event_id",r->{
            String state=r.getString("job_state");
            Long received=r.getObject("received_at",Long.class),visible=r.getObject("visible_at",Long.class);
            long start=r.getLong("occurred_at");
            int attempts=r.getInt("attempts");
            String stage;
            if("cancelled".equals(state) || "obsolete".equals(state)) stage=state;
            else if(received==null && r.getBoolean("exhausted")) stage="deadLetter";
            else if(received==null && attempts>=8 && r.getLong("sending_until")<=now && r.getObject("sent_at")==null)
                stage="sendExhausted";
            else if("dead".equals(state)) stage="dead";
            else if(received==null) stage=r.getObject("sent_at")==null?"pending":"awaitingConsumer";
            else if("running".equals(state) || "claimed".equals(state))
                stage=r.getLong("running_until")<=now?"expiredLease":"running";
            else if("ready".equals(state) || "waiting".equals(state)) stage="waiting";
            else stage=state==null?"delivered":state;
            long age=Math.max(0,now-start),duplicates=Math.max(0,r.getLong("receipts")-1);
            totals.add(stage,age,duplicates);
            if(phase!=null && !phase.equals(stage)) return;
            if(items.size()>=100) { totals.truncated=true; return; }
            items.add(new Row(r.getString("event_id"),r.getString("event_type"),r.getString("trace_id"),
                r.getString("job_id"),stage,state,r.getString("consumer_group"),age,
                "waiting".equals(stage)?Math.max(0,now-received):null,
                "running".equals(stage) || "expiredLease".equals(stage)?r.getLong("running_until"):null,
                visible==null?null:Math.max(0,visible-start),
                attempts,r.getLong("failures"),r.getInt("work_retries"),duplicates,r.getBoolean("exhausted")));
        },args.toArray());
        var audit=data.db.query("""
            select a.event_id,a.trace_id,a.decided_at,a.outcome from event_replay_audit a
            left join event_operations e on a.event_id=e.event_id
            """+filter.toString().replace("e.event_id","a.event_id").replace("e.trace_id","a.trace_id")+
                " order by a.decided_at desc limit 50",
            (r,i)->new Audit(r.getString(1),r.getString(2),r.getLong(3),r.getString(4)),args.toArray());
        return new Report(totals.pending,totals.oldest,totals.consuming,totals.waiting,totals.running,
            totals.expired,totals.unsent,totals.dead,totals.duplicates,totals.truncated,items,audit);
    }

    private static final class Totals {
        long pending,oldest,consuming,waiting,running,expired,unsent,dead,duplicates;
        boolean truncated;
        void add(String stage,long age,long suppressed) {
            duplicates+=suppressed;
            switch(stage) {
                case "pending" -> { pending++; oldest=Math.max(oldest,age); }
                case "awaitingConsumer" -> consuming++;
                case "waiting" -> waiting++;
                case "running" -> running++;
                case "expiredLease" -> expired++;
                case "sendExhausted" -> unsent++;
                case "deadLetter" -> dead++;
            }
        }
    }
}
