package local.workspace.delivery;

import java.time.Instant;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class BatchJobs {
    private final DeliveryDatabase data;
    private final BatchMapper mapper;

    BatchJobs(DeliveryDatabase data,BatchMapper mapper) {
        this.data=data;
        this.mapper=mapper;
    }

    record Document(UUID manual,int version) {}
    record Receipt(String jobId) {}
    record Item(String name,Integer version,String state,String step,String lastSuccess,boolean retryable) {}

    Receipt documents(String account,List<Document> input) {
        if(input.isEmpty() || input.size()>50 || input.stream().anyMatch(d->d==null || d.manual==null || d.version<1)
            || input.stream().map(Document::manual).distinct().count()!=input.size())
            throw new ResponseStatusException(BAD_REQUEST);
        return data.tx.execute(tx->{
            var targets=new TreeSet<String>();
            for(var doc:input.stream().sorted(Comparator.comparing(Document::manual)).toList()) {
                if(data.db.queryForList("select id from project_manual where owner=? and id=? for update",
                    UUID.class,account,doc.manual).isEmpty()) throw new ResponseStatusException(NOT_FOUND);
                var latest=data.db.queryForMap("""
                    select id,version_number,status from manual_version where project_id=? order by version_number desc limit 1
                    """,doc.manual);
                if(!Integer.valueOf(doc.version).equals(latest.get("version_number")) ||
                    !Set.of("READY","EMPTY","FAILED").contains(latest.get("status"))) throw new ResponseStatusException(CONFLICT);
                targets.add(latest.get("id").toString());
            }
            return submit(account,targets,null,null,null,null);
        });
    }

    Receipt repositories(String account,String project,String instance,long revision,String connection,
                         SortedSet<String> targets) {
        return data.tx.execute(tx->submit(account,targets,project,instance,connection,revision));
    }

    private Receipt submit(String account,SortedSet<String> targets,String project,String instance,String connection,Long revision) {
        String scope=project==null?"documents":project+"/"+connection+"/"+revision;
        data.db.queryForObject("select account from delivery_account where account=? for update",String.class,account);
        var active=data.db.queryForList("select job_id from work_batch where account=? and active_scope=?",
            String.class,account,scope);
        if(!active.isEmpty()) {
            var current=data.db.queryForList("select target from work_batch_item where job_id=?",String.class,active.get(0));
            if(targets.equals(new HashSet<>(current))) return new Receipt(active.get(0));
            throw new ResponseStatusException(CONFLICT);
        }
        String id=UUID.randomUUID().toString();
        mapper.enqueue(id,account,System.currentTimeMillis(),UUID.randomUUID().toString(),
            project==null?"documents":"sync",scope,project,instance,connection,revision);
        for(String target:targets) {
            if(project==null) data.db.update("""
                insert into work_batch_item(job_id,target,last_success) values(?,?,(
                    select i.last_success from work_batch_item i join work_batch j on j.job_id=i.job_id
                    where j.account=? and i.target=? and i.state='success' order by j.requested_at desc limit 1))
                """,id,target,account,target);
            else if(data.db.update("""
                insert into work_batch_item(job_id,target,last_success,association)
                select ?,?,s.last_success,r.batch_revision from delivery_repository_sync s
                join delivery_repository r on r.project=s.project and r.instance=s.instance and r.repository_id=s.repository_id
                join delivery_connection c on c.project=s.project and c.account=s.account
                where s.project=? and s.instance=? and s.account=? and s.repository_id=?
                and r.attached and not c.paused and c.generation=?
                """,id,target,project,instance,account,Long.valueOf(target),connection)!=1)
                throw new ResponseStatusException(CONFLICT);
        }
        return new Receipt(id);
    }

    void control(String account,JobCenter.Job job,boolean retry) {
        if(retry) {
            retry(account,job);
            return;
        }
        if(data.db.update("""
            update work_batch set state='cancelled',control_revision=control_revision+1,execution_id=null,
                active_scope=null,lease_until=0
            where job_id=? and account=? and control_revision=? and
                (state in ('pending','ready') or (state='running' and lease_until>?))
            """,job.id(),account,job.version(),System.currentTimeMillis())!=1) throw new ResponseStatusException(CONFLICT);
        data.db.update("""
            update work_batch_item set state='cancelled',step='已取消，停止后续处理'
            where job_id=? and state in ('queued','running')
            """,job.id());
    }

    // Attempts are explicit and apply only to already activated work. Do not republish the MQ event.
    private static final int MAX_RETRIES=2;
    private void retry(String account,JobCenter.Job job) {
        data.db.queryForObject("select account from delivery_account where account=? for update",String.class,account);
        long now=System.currentTimeMillis();
        if(data.db.update("""
            update work_batch j set state='ready',control_revision=control_revision+1,
                resume_after=case when retry_count=0 then ? else ? end,retry_count=retry_count+1,
                active_scope=coalesce(project || '/' || connection_id || '/' || cast(grant_revision as varchar(32)),'documents')
            where job_id=? and account=? and state='done' and control_revision=? and retry_count<?
                and requested_at>? and not exists (select 1 from work_batch other
                    where other.account=j.account and coalesce(other.project,'')=coalesce(j.project,'')
                    and other.job_id<>j.job_id and (other.requested_at>=j.requested_at or other.active_scope is not null))
                and (j.project is null or exists (select 1 from delivery_connection c
                    join delivery_account a on a.account=c.account where c.project=j.project and c.account=j.account
                    and not c.paused and c.generation=j.connection_id and a.gitlab_revision=j.grant_revision))
            """,now+2000,now+4000,job.id(),account,job.version(),MAX_RETRIES,now-86_400_000)!=1)
            throw new ResponseStatusException(CONFLICT);
        int count=data.db.update("""
            update work_batch_item set state='queued',retryable=false,step='等待重试'
            where job_id=? and state='failed' and retryable
            """,job.id());
        // A currently hidden failure must never be included in a visible retry.
        if(count==0 || count!=job.items().stream().filter(Item::retryable).count())
            throw new ResponseStatusException(CONFLICT);
    }

    private record Row(String id,long at,Item item,int version,String state,long lease,int retries) {}

    private static final String CONTROL="""
            ,j.control_revision,j.state,j.lease_until,j.retry_count,
            not exists(select 1 from work_batch other where other.account=j.account
                and coalesce(other.project,'')=coalesce(j.project,'') and other.job_id<>j.job_id
                and (other.requested_at>=j.requested_at or other.active_scope is not null)) as latest_batch
            """;

    private Row row(java.sql.ResultSet r,boolean document) throws java.sql.SQLException {
        boolean retryable=r.getBoolean(13) && r.getInt(11)<MAX_RETRIES && r.getBoolean(12)
            && r.getLong(2)>System.currentTimeMillis()-86_400_000;
        var item=new Item(r.getString(3),document?r.getInt(4):null,r.getString(5),r.getString(6),r.getString(7),retryable);
        return new Row(r.getString(1),r.getLong(2),item,r.getInt(8),r.getString(9),r.getLong(10),r.getInt(11));
    }

    List<JobCenter.Job> documents(String account) {
        var rows=data.db.query("""
            select j.job_id,j.requested_at,v.filename,v.version_number,i.state,i.step,i.last_success
            """+CONTROL+"""
            ,i.retryable and not v.archived and v.version_number=(select max(w.version_number)
                from manual_version w where w.project_id=v.project_id)
            from work_batch j join work_batch_item i on i.job_id=j.job_id
            join manual_version v on cast(v.id as varchar(36))=i.target
            join project_manual p on p.id=v.project_id and p.owner=j.account
            where j.account=? and j.kind='documents' order by j.requested_at desc,j.job_id,v.filename,i.target
            """,(r,n)->row(r,true),account);
        return group(null,rows);
    }

    // Both views use the same live, account-specific coverage. Never expose stored repository names.
    List<JobCenter.Job> repositories(String account,String project,String instance,List<ProjectRepositories.Position> positions) {
        var readable=new HashMap<String,String>();
        for(var position:positions) readable.put(position.id(),position.path());
        if(readable.isEmpty()) return List.of();
        var rows=data.db.query("""
            select j.job_id,j.requested_at,r.path,null,i.state,i.step,i.last_success
            """+CONTROL+"""
            ,i.retryable,i.target
            from work_batch j join work_batch_item i on i.job_id=j.job_id
            join delivery_repository r on r.project=j.project and r.instance=j.instance
                and cast(r.repository_id as varchar(36))=i.target and r.batch_revision=i.association and r.attached
            join delivery_connection c on c.project=j.project and c.account=j.account
            join delivery_account a on a.account=j.account
            where j.account=? and j.project=? and j.instance=? and c.generation=j.connection_id
                and not c.paused and j.grant_revision=a.gitlab_revision
            order by j.requested_at desc,j.job_id,r.repository_id
            """,(r,n)->!r.getString(3).equals(readable.get(r.getString(14)))?null:
                row(r,false),
                account,project,instance);
        return group(project,rows.stream().filter(Objects::nonNull).toList());
    }

    private List<JobCenter.Job> group(String project,List<Row> rows) {
        var grouped=new LinkedHashMap<String,List<Item>>();
        for(var row:rows) grouped.computeIfAbsent(row.id,k->new ArrayList<>()).add(row.item);
        var result=new ArrayList<JobCenter.Job>();
        for(var row:rows) {
            var items=grouped.remove(row.id);
            if(items!=null) result.add(view(row,project,items));
        }
        return result;
    }

    private JobCenter.Job view(Row row,String project,List<Item> items) {
        boolean cancel=Set.of("ready","pending").contains(row.state)
            || row.state.equals("running") && row.lease>System.currentTimeMillis();
        long queued=items.stream().filter(i->i.state.equals("queued")).count();
        long success=items.stream().filter(i->i.state.equals("success")).count();
        String state=row.state.equals("cancelled")?"cancelled":queued>0 && !row.state.equals("running")?"queued":
            queued>0 || items.stream().anyMatch(i->i.state.equals("running"))?"running":
            success==items.size()?"success":success>0?"partial":"failed";
        boolean retry=row.state.equals("done") && items.stream().anyMatch(Item::retryable);
        String reason=state.equals("queued")?(row.retries>0?"等待第 "+row.retries+" 次重试":"等待后台处理"):
            retry?"仅重试可恢复的失败项，已成功项保持不变。":
            state.equals("partial") || state.equals("failed")?"请回到来源核对权限和当前版本后重新提交。":"";
        return new JobCenter.Job(row.id,project==null?"documents":"sync",project,Instant.ofEpochMilli(row.at),
            project==null?"批量处理手册":"仓库同步",state,
            List.of(),reason,cancel,retry,false,false,null,null,items,row.version);
    }
}
