package local.workspace.delivery;

import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.CONFLICT;

// Only an explicit check can attest a local duty cycle. Never retain report bodies or
// credentials. Eviction, restart and expiry all fall back to the local responsibility.
final class TodoVerifications {
    record Key(String account,String project,String task) {}
    record Version(int term,int cycle,String stamp,String binding,String sources,String generation) {
        boolean current(Key key,DutyCycles.Sources latest) {
            return binding.equals(latest.binding(key.project,sources))
                && generation.equals(latest.generation(key.project,sources));
        }
    }
    static final class Check {
        private final String login;
        private final long started=System.nanoTime();
        private Version candidate;
        private Version version;
        Check(String login) {this.login=login;}
        // Only the request thread can stage a candidate. List queries see it after finish.
        void stage(Version value) {candidate=value;}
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
    synchronized Check match(Key key,String login,Version version) {
        var check=checks.get(key);
        return check!=null && check.fresh() && check.login.equals(login) && version.equals(check.version)?check:null;
    }
    synchronized void requireCurrent(Map<Key,Check> used,DutyCycles.Sources latest) {
        used.forEach((key,check)->{
            if(checks.get(key)!=check || !check.fresh() || !check.version.current(key,latest))
                throw new ResponseStatusException(CONFLICT);
        });
    }
}
