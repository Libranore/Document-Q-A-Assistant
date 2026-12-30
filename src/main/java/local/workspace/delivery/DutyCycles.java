package local.workspace.delivery;

import java.util.*;
import static local.workspace.delivery.DeliveryTasks.*;

// Called inside the existing report transaction, with the task locked by DeliveryTasks.
final class DutyCycles {
    private DutyCycles() {}

    // Report bindings survive a normal sync. A short-lived list verification also needs
    // the exact source generation that was checked, without changing stored access keys.
    record Sources(Map<String,Map<Long,String>> bindings,Map<String,Map<Long,String>> generations) {
        String binding(String project,String ids) {return access(bindings.get(project),ids);}
        String generation(String project,String ids) {return access(generations.get(project),ids);}
    }
    static Sources authorized(DeliveryDatabase data,RepositorySync sync,String account) {
        var identity=sync.personal.readVersion(account);
        if(identity.expired()) return new Sources(Map.of(),Map.of());
        var keys=new HashMap<String,Map<Long,String>>();
        var generations=new HashMap<String,Map<Long,String>>();
        data.db.query("""
            select p.id,c.generation,r.repository_id,s.generation,r.path,b.expires_at,
              exists(select 1 from delivery_repository_change x where x.project=p.id
                and x.instance=r.instance and x.repository_id=r.repository_id)
            from delivery_project p join delivery_member m on m.project=p.id and m.accepted=true
            join delivery_connection c on c.project=p.id and c.account=m.account and c.paused=false
            left join delivery_gitlab_binding b on b.account=m.account and b.instance=p.gitlab_host
            join delivery_repository r on r.project=p.id and r.instance=p.gitlab_host and r.attached=true
            join delivery_repository_sync s on s.project=p.id and s.account=m.account
              and s.instance=r.instance and s.repository_id=r.repository_id
            where m.account=? and p.gitlab_host=? and s.healthy=true order by p.id,r.repository_id
            """,r->{
                String key=r.getString(2)+"/"+identity.revision()+"/"+r.getLong(3)+"/"+r.getString(5);
                keys.computeIfAbsent(r.getString(1),k->new TreeMap<>()).put(r.getLong(3),key);
                Long expiry=r.getObject(6,Long.class);
                if(!r.getBoolean(7) && (expiry==null || expiry>java.time.Instant.now().getEpochSecond()))
                    generations.computeIfAbsent(r.getString(1),k->new TreeMap<>()).put(r.getLong(3),r.getString(4));
            },account,sync.git.host);
        return new Sources(keys,generations);
    }

    static String access(Map<Long,String> links,String ids) {
        if(links==null || ids==null) return null;
        var active=new ArrayList<String>();
        for(String id:ids.split(",")) {
            var link=links.get(Long.valueOf(id));
            if(link==null) return null;
            active.add(link);
        }
        return EvidenceSearch.digest(String.join("|",active));
    }

    static void observe(DeliveryDatabase data,RepositorySync sync,String project,View view) {
        if(view.snapshots().isEmpty() || !view.latest().fullyVisible() || view.target()==null) {
            data.db.update("update delivery_duty_cycle set access_key='' where task=? and checked_by=?",view.id(),view.owner());
            return;
        }
        Snapshot report=view.latest();
        var sources=new TreeSet<Long>();
        if(view.issueRepositoryId()!=null) sources.add(view.issueRepositoryId());
        view.mergeRequests().forEach(merge->sources.add(merge.repositoryId()));
        if(sources.isEmpty()) return;
        String ids=String.join(",",sources.stream().map(String::valueOf).toList());
        String access=authorized(data,sync,view.owner()).binding(project,ids);
        if(access==null) {
            data.db.update("update delivery_duty_cycle set access_key='' where task=? and checked_by=?",view.id(),view.owner());
            return;
        }
        // A restored login alone cannot revive a verdict. Match the exact re-projected snapshot.
        for(var original:view.snapshots()) if(original.fullyVisible() && original!=report) {
            data.db.update("""
                update delivery_duty_cycle set access_key=? where task=? and checked_by=? and checked_at=?
                and source_ids=? and fingerprint=? and action=? and access_key<>? and
                cycle<(select max(cycle) from delivery_duty_cycle where task=?)
                """,access,view.id(),view.owner(),original.at(),ids,fingerprint(sync,original),action(original),access,view.id());
        }
        String fingerprint=fingerprint(sync,report);
        boolean missing=report.items().isEmpty() || report.items().stream().anyMatch(row->!row.test().equals("通过"));
        recordCycle(data,view,report,ids,access,fingerprint,missing,action(report));
    }
    static String action(Snapshot report) {
        boolean conflict=report.items().stream().anyMatch(row->row.test().equals("结果矛盾"));
        boolean failure=report.items().stream().anyMatch(row->row.test().equals("失败"));
        return conflict?"conflict":failure?"failure":report.verified()?"confirm":"blocked";
    }
    static String fingerprint(RepositorySync sync,Snapshot report) {
        return EvidenceSearch.digest(sync.encode(report.versions().isEmpty()
            ? report.sha() : new TreeSet<>(report.versions().stream().map(Object::toString).toList())));
    }
    private static void recordCycle(DeliveryDatabase data,View view,Snapshot report,String ids,String access,
                                    String fingerprint,boolean missing,String action) {
        var db=data.db;
        record Last(int cycle,String key,boolean needed,boolean resolved) {}
        var last=db.query("""
            select cycle,fingerprint,evidence_needed,resolved from delivery_duty_cycle where task=? order by cycle desc limit 1
            """,(r,i)->new Last(r.getInt(1),r.getString(2),r.getBoolean(3),r.getBoolean(4)),view.id()).stream().findFirst().orElse(null);
        if(last==null || !last.key.equals(fingerprint) || (last.needed && last.resolved && missing)) {
            // Under the task lock, retire every form opened for the previous cycle.
            if(last!=null) db.update("insert into delivery_duty(task) values(?) on conflict do nothing",view.id());
            db.update("update delivery_duty set plan_version=plan_version+1 where task=?",view.id());
            db.update("""
                insert into delivery_duty_cycle(task,cycle,fingerprint,checked_by,owner_account,assignee,due_at,
                    action,evidence_needed,resolved,checked_at,access_key,source_ids)
                select t.id,?,?,?,t.owner_account,d.assignee,d.due_at,?,?,?,?,?,?
                from delivery_task t left join delivery_duty d on d.task=t.id where t.id=?
                """,last==null?1:last.cycle+1,fingerprint,view.owner(),action,missing,!missing,report.at(),access,ids,view.id());
        } else {
            db.update("""
                update delivery_duty_cycle set checked_by=?,owner_account=?,action=?,evidence_needed=?,
                  resolved=?,checked_at=?,access_key=?,source_ids=? where task=? and cycle=?
                """,view.owner(),view.owner(),action,last.needed || missing,!missing,report.at(),access,ids,view.id(),last.cycle);
        }
    }
}
