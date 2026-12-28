package local.workspace.delivery;

import java.util.concurrent.*;
import java.util.function.Predicate;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/** Only the immutable text is cached. Job ownership, versions and visibility always come from the database. */
@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class BriefCache {
    private record Key(String account,BriefJobs.Status status,String policy) {}
    private record Value(String text,long until) {}
    private final ConcurrentMap<Key,Value> texts=new ConcurrentHashMap<>();
    private final DeliveryDatabase data;

    BriefCache(DeliveryDatabase data) { this.data=data; }

    String read(String account,BriefJobs.Status status,String policy) {
        long now=System.nanoTime();
        if(texts.size()>=512) {
            texts.values().removeIf(value->value.until<=now);
            if(texts.size()>=512) texts.keySet().stream().findFirst().ifPresent(texts::remove);
        }
        return texts.compute(new Key(account,status,policy),(key,hit)->{
            if(hit!=null && hit.until>now) return hit;
            String value=data.db.queryForObject("select result_text from brief_job where job_id=? and account=?",
                String.class,status.jobId(),account);
            return new Value(value,now+TimeUnit.SECONDS.toNanos(ThreadLocalRandom.current().nextInt(90,151)));
        }).text;
    }

    // The due marker is committed with the business write. Bursts share a single short debounce window.
    void changed(String project) {
        long now=System.currentTimeMillis();
        data.db.update("""
            update brief_target set check_after=? where watch_until>? and check_after>?
            and (space_id=? or (space_id='personal' and exists (
                select 1 from delivery_member m where m.account=brief_target.account and m.accepted and m.project=?)))
            """,now+600,now,now+600,project,project);
        evict(key->key.status.project()==null || project.equals(key.status.project()));
    }

    void replaced(String job) { evict(key->job.equals(key.status.jobId())); }

    // Replayed requests can only evict predecessors, never a newer entry.
    void activated(String job) {
        data.db.query("select account,space_id,period,generation,topic from brief_job where job_id=?",r->{
            String account=r.getString(1),space=r.getString(2),period=r.getString(3),topic=r.getString(5);
            long generation=r.getLong(4);
            evict(key->key.account.equals(account) && key.status.generation()<generation
                && period.equals(key.status.window().name()) && topic.equals(key.status.topic().name())
                && space.equals(key.status.project()==null?"personal":key.status.project()));
        },job);
    }

    private void evict(Predicate<Key> invalid) {
        TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
            @Override public void afterCommit() { texts.keySet().removeIf(invalid); }
        });
    }
}
