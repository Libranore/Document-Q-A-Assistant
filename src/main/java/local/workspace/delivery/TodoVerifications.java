package local.workspace.delivery;

import java.time.Duration;
import java.util.*;
import org.springframework.stereotype.Component;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.CONFLICT;

// Only an explicit check can attest a local duty cycle. Never retain report bodies or
// credentials. Eviction, restart and expiry all fall back to the local responsibility.
@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
final class TodoVerifications {
    record Key(String account,String project,String task) {}
    record Version(int term,int cycle,String stamp,String binding,String sources,String generation) {
        boolean current(Key key,DutyCycles.Sources latest) {
            return binding.equals(latest.binding(key.project,sources))
                && generation.equals(latest.generation(key.project,sources));
        }
    }
    static final class Check {
        final String revision=UUID.randomUUID().toString();
        private final String login;
        private Set<TodoSources.Target> targets=Set.of();
        void bind(String project,DeliveryTasks.View view) {
            if(view.issueRepositoryId()==null) return;
            var sources=new LinkedHashSet<TodoSources.Target>();
            sources.add(new TodoSources.Target(project,view.issueRepositoryId(),true,view.target().issue()));
            for(var mr:view.mergeRequests())
                sources.add(new TodoSources.Target(project,mr.repositoryId(),false,mr.mr()));
            targets=Set.copyOf(sources);
        }
        private final long started=System.nanoTime();
        private Version candidate;
        private Version version;
        Check(String login) {this.login=login;}
        // Only the request thread can stage a candidate. List queries see it after finish.
        void stage(Version value) {candidate=value;}
        boolean matches(Version expected) {return expected.equals(version);}
        boolean fresh() {return System.nanoTime()-started<Duration.ofMinutes(1).toNanos();}
    }
    private final Map<Key,Check> checks=new LinkedHashMap<>() {
        @Override protected boolean removeEldestEntry(Map.Entry<Key,Check> entry) {return size()>4096;}
    };

    // Rechecking from any session of this account immediately invalidates the last result.
    // Only the newest attempt may publish, even when an older network call finishes later.
    synchronized Check begin(Key key,String login) {
        var check=new Check(login);
        checks.put(key,check);
        return check;
    }
    synchronized void finish(Key key,Check check,DutyCycles.Sources latest) {
        if(checks.get(key)!=check) throw new ResponseStatusException(CONFLICT);
        Version version=check.candidate;
        if(version==null) checks.remove(key);
        else if(check.fresh() && version.current(key,latest)) check.version=version;
        else throw new ResponseStatusException(CONFLICT);
    }
    // Snapshot under the lock, but never hold it across a network or database read.
    private synchronized Map<Key,Check> candidates(String account,String login,String project,DutyCycles.Sources access) {
        var active=new LinkedHashMap<Key,Check>();
        checks.forEach((key,check)->{
            if(key.account.equals(account) && (project==null || project.equals(key.project))
                && check.login.equals(login) && check.fresh() && check.version!=null
                && check.version.current(key,access)) active.put(key,check);
        });
        return active;
    }
    Map<Key,Check> readable(String account,String login,String project,DutyCycles.Sources access,RepositorySync sync) {
        var active=candidates(account,login,project,access);
        var targets=new LinkedHashSet<TodoSources.Target>();
        active.values().forEach(check->targets.addAll(check.targets));
        var allowed=TodoSources.readable(account,sync,targets);
        synchronized(this) {
            active.entrySet().removeIf(entry->{
                var check=entry.getValue();
                if(check.targets.isEmpty() || !allowed.containsAll(check.targets)) {
                    checks.remove(entry.getKey(),check);
                    return true;
                }
                return checks.get(entry.getKey())!=check;
            });
        }
        return active;
    }
    // The open drawer checks only local state. An explicit recheck replaces its proof
    // immediately, including when the other request is still pending or failed.
    boolean current(Key key,String login,String revision,DeliveryDatabase data,RepositorySync sync) {
        Check check;
        synchronized(this) {
            check=checks.get(key);
            if(check==null || !check.revision.equals(revision) || check.version==null ||
                !check.login.equals(login) || !check.fresh()) return false;
        }
        var version=check.version;
        if(!version.current(key,DutyCycles.authorized(data,sync,key.account))) return false;
        var stamps=data.db.query("""
            select c.checked_at,c.fingerprint,c.action from delivery_task t join delivery_duty_cycle c on c.task=t.id
            where t.project=? and t.id=? and t.owner_account=? and t.responsibility_version=? and not t.completed
              and t.cancellation_reason is null and c.checked_by=? and c.access_key=? and c.cycle=?
              and c.cycle=(select max(cycle) from delivery_duty_cycle where task=t.id)
            """,(r,i)->r.getString(1)+"/"+r.getString(2)+"/"+r.getString(3),
            key.project,key.task,key.account,version.term,key.account,version.binding,version.cycle);
        synchronized(this) {return stamps.contains(version.stamp) && checks.get(key)==check && check.fresh();}
    }
    synchronized void requireCurrent(Map<Key,Check> used,DutyCycles.Sources latest) {
        used.forEach((key,check)->{
            if(checks.get(key)!=check || !check.fresh() || !check.version.current(key,latest))
                throw new ResponseStatusException(CONFLICT);
        });
    }
}
