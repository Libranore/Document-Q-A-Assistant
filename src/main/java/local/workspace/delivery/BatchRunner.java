package local.workspace.delivery;

import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.*;
import local.workspace.Manuals;
import org.slf4j.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class BatchRunner {
    private final Logger log=LoggerFactory.getLogger(BatchRunner.class);
    private final DeliveryDatabase data;
    private final Manuals manuals;
    private final RepositorySync sync;
    // Keep the backlog in the database. Never queue uploads on an interactive executor.
    private final ScheduledExecutorService worker=Executors.newSingleThreadScheduledExecutor();

    BatchRunner(DeliveryDatabase data,Manuals manuals,RepositorySync sync) {
        this.sync=sync;
        this.data=data;
        this.manuals=manuals;
    }

    @PostConstruct void start() {
        worker.scheduleWithFixedDelay(this::step,0,400,TimeUnit.MILLISECONDS);
    }
    @PreDestroy void stop() { worker.shutdownNow(); }

    record Claim(String job,String account,String target,String project,String execution,int version) {}

    // Only queued steps are safe to start. Expired work never runs a second time implicitly.
    private void reconcile(long now) {
        data.tx.executeWithoutResult(tx->{
            var ids=data.db.queryForList("""
                select job_id from work_batch where
                  (state='running' and lease_until<=?) or
                  (state='pending' and ((sent_at is null and attempts>=8 and send_until<=?) or sent_at<=?))
                  or (state in ('pending','ready') and requested_at<=?)
                limit 8 for update
                """,String.class,now,now,now-600000,now-TimeUnit.DAYS.toMillis(1));
            for(String id:ids) {
                data.db.update("""
                    update work_batch_item set state='failed',step='处理已中断，请重新核对'
                    where job_id=? and state in ('queued','running')
                    """,id);
                data.db.update("update work_batch set state='done',control_revision=control_revision+1,execution_id=null,active_scope=null where job_id=?",id);
            }
        });
    }

    private Claim claim(long now) {
        var next=data.db.query("""
            select j.job_id,j.account,i.target,j.project,j.control_revision from work_batch j join work_batch_item i on j.job_id=i.job_id
            where j.state='ready' and i.state='queued' and j.resume_after<=? order by j.requested_at,j.job_id,i.target limit 1
            """,(r,i)->new Claim(r.getString(1),r.getString(2),r.getString(3),r.getString(4),UUID.randomUUID().toString(),r.getInt(5)),now);
        if(next.isEmpty()) return null;
        var claim=next.get(0);
        if(data.db.update("""
            update work_batch set state='running',control_revision=control_revision+1,execution_id=?,lease_until=? where job_id=? and state='ready' and control_revision=? and resume_after<=?
            """,claim.execution,now+120000,claim.job,claim.version,now)==0) return null;
        if(data.db.update("""
            update work_batch_item set state='running' where job_id=? and target=? and state='queued'
            """,claim.job,claim.target)!=1) throw new IllegalStateException();
        return claim;
    }

    private void step() {
        try {
            long now=System.currentTimeMillis();
            reconcile(now);
            var claim=data.tx.execute(tx->claim(now));
            if(claim==null) return;
            try {
                if(claim.project!=null) {
                    synchronize(claim);
                    return;
                }
                data.tx.executeWithoutResult(tx->{
                    switch(manuals.reindex(claim.account,UUID.fromString(claim.target))) {
                        case READY -> finish(claim,"success","已建立段落索引",Instant.now().toString());
                        case EMPTY -> finish(claim,"failed","解析失败，正文为空，请上传新版",null);
                        case CHANGED -> finish(claim,"failed","版本变化，请核对后重新选择",null);
                    }
                });
            } catch(RuntimeException failure) {
                log.warn("Batch item interrupted job={} ({})",claim.job,failure.getClass().getSimpleName());
                String step=claim.project==null?"建立索引失败，已保留原有版本":"无法核实同步权限，请重新核对";
                data.tx.executeWithoutResult(tx->finish(claim,"failed",step,null,claim.project==null));
            }
        } catch(RuntimeException failure) {
            log.warn("Batch reconciliation deferred ({})",failure.getClass().getSimpleName());
        }
    }

    private void synchronize(Claim claim) {
        var batch=new RepositorySync.BatchCommit() {
            public boolean current() {
                return Boolean.TRUE.equals(data.db.queryForObject("""
                    select exists(select 1 from work_batch j join work_batch_item i on i.job_id=j.job_id
                    join delivery_account a on a.account=j.account and j.grant_revision=a.gitlab_revision
                    join delivery_member m on m.project=j.project and m.account=j.account and m.accepted
                    join delivery_connection c on c.project=j.project and c.account=j.account
                        and c.generation=j.connection_id and not c.paused
                    join delivery_repository r on r.project=j.project and r.instance=j.instance
                        and r.attached and r.repository_id=? and r.batch_revision=i.association
                    where j.job_id=? and j.execution_id=? and j.lease_until>? and j.instance=? and i.target=?)
                    """,Boolean.class,Long.valueOf(claim.target),claim.job,claim.execution,
                    System.currentTimeMillis(),sync.git.host,claim.target));
            }
            public void complete(String at) {
                if(!current()) throw new IllegalStateException();
                finish(claim,"success","已同步",at);
            }
        };
        if(!sync.synchronize(claim.project,claim.account,Long.parseLong(claim.target),batch)) {
            boolean allowed=batch.current() && sync.verified(claim.project,claim.account,Long.valueOf(claim.target))!=null;
            data.tx.executeWithoutResult(tx->finish(claim,allowed?"failed":"paused",
                allowed?"读取仓库变更失败或已被更新，请核对最新同步结果":"权限变化，已暂停本项",null,allowed));
        }
    }

    private void finish(Claim claim,String state,String step,String success) {
        finish(claim,state,step,success,false);
    }

    private void finish(Claim claim,String state,String step,String success,boolean retryable) {
        if(data.db.update("""
            update work_batch set state='ready',control_revision=control_revision+1,execution_id=null,lease_until=0
            where job_id=? and execution_id=? and state='running' and lease_until>?
            """,claim.job,claim.execution,System.currentTimeMillis())!=1) throw new IllegalStateException();
        if(data.db.update("""
            update work_batch_item set state=?,step=?,retryable=?,last_success=coalesce(?,last_success)
            where job_id=? and target=? and state='running'
            """,state,step,retryable,success,claim.job,claim.target)!=1) throw new IllegalStateException();
        data.db.update("""
            update work_batch set state='done',active_scope=null where job_id=?
            and not exists(select 1 from work_batch_item where job_id=? and state='queued')
            """,claim.job,claim.job);
    }
}
