package local.workspace.delivery;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import java.math.BigInteger;
import java.time.Instant;
import java.util.*;
import local.workspace.ModelPolicy;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.BAD_REQUEST;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
class Usage {
    private final DeliveryDatabase data;
    private final ObjectMapper json;
    private final DeliveryTasks tasks;
    private final ProjectQuestions questions;

    Usage(DeliveryDatabase data,ObjectMapper json,DeliveryTasks tasks,ProjectQuestions questions) {
        this.tasks=tasks;
        this.questions=questions;
        this.data=data;
        this.json=json;
    }

    record Period(Instant from,Instant until) {
        boolean includes(Instant at) {
            return (from==null || !at.isBefore(from)) && (until==null || at.isBefore(until));
        }
    }
    static class Totals {
        public int calls,failures,retries,timeouts,possiblyBilled,unknownTokens,unknownCosts,cacheHits,unconfirmed;
        public BigInteger tokens,costMicros;

        void uncertain() {
            unconfirmed++;
            possiblyBilled++;
            unknownCosts++;
            unknownTokens++;
        }
        private void call(String result,boolean retry,long count,long rate) {
            calls++;
            if(retry) retries++;
            if(!Set.of("complete","model-complete").contains(result)) {
                failures++;
                possiblyBilled++;
                if("timeout".equals(result)) timeouts++;
            }
            if(count<0) unknownTokens++;
            else tokens=Objects.requireNonNullElse(tokens,BigInteger.ZERO).add(BigInteger.valueOf(count));
            if(count<0 || rate<0) unknownCosts++;
            else costMicros=Objects.requireNonNullElse(costMicros,BigInteger.ZERO)
                .add(BigInteger.valueOf(count).multiply(BigInteger.valueOf(rate)));
        }
        void add(JsonNode trace,Instant recorded,Period period,boolean manualRetry) {
            String outcome=trace.path("outcome").asText();
            var results=new ArrayList<String>();
            for(var item:trace.path("stages")) {
                String stage=item.path("stage").asText();
                if(Set.of("model-complete","retry","model-error").contains(stage)) results.add(stage);
                if("timeout".equals(stage)) outcome="timeout";
                if(Set.of("candidate-cache-hit","delivery-cache-hit","brief-cache-hit").contains(stage) && period.includes(recorded)) cacheHits++;
            }
            if(!trace.has("requests")) {
                // Older diagnostics recorded the provider total only on single-call runs.
                if(!period.includes(recorded)) return;
                int n=trace.path("calls").asInt();
                for(int i=0;i<n;i++) {
                    String result=i<results.size()?results.get(i):outcome;
                    if(i==n-1 && "timeout".equals(outcome)) result=outcome;
                    call(result,i>0 || manualRetry,n==1?trace.path("tokens").asLong(-1):-1,-1);
                }
                return;
            }
            for(var request:trace.path("requests")) {
                if(period.includes(Instant.parse(request.path("at").asText()))) {
                    call(request.path("result").asText(outcome),request.path("retry").asBoolean() || manualRetry,
                        request.path("tokens").asLong(-1),request.path("rateMicros").asLong(-1));
                }
            }
        }
    }
    enum Dimension {user,project,conversation,task,scene,model}
    record Label(String key,String label) {
        Label(String value) {this(value,value);}
    }
    record Group(String key,String label,Totals totals) {}
    record Report(Totals totals,List<Group> groups) {}
    record Context(String account,String project,String name,String conversation,String job) {
        Label label(Dimension dimension,JsonNode trace) {
            return switch(dimension) {
                case user -> new Label(account);
                case scene -> new Label(trace.path("scene").asText());
                case model -> new Label(trace.path("model").asText());
                case project -> name!=null?new Label(project,name):
                    new Label(project==null && ("manual".equals(trace.path("scene").asText()) ||
                        job!=null && "brief".equals(trace.path("scene").asText()))?"个人空间":"已不可访问");
                // Keep the internal job key for deduplication, never expose it from a raw trace.
                case task -> new Label(job==null?"无关联任务":project!=null && name==null?"已不可访问":job);
                case conversation -> new Label(conversation==null?"无可见会话":conversation);
            };
        }
    }

    private JsonNode parse(String text) {
        try {return json.readTree(text);}
        catch(java.io.IOException bad) {throw new IllegalStateException("Invalid usage record");}
    }

    // Project questions have separate turn IDs. Resolve a follow-up only within
    // a currently joined project and an unbroken chain belonging to this account.
    private record Link(String project,String id) {}
    private Map<Link,String> conversations(String account) {
        record Turn(Link link,String question,JsonNode payload) {}
        var turns=data.db.query("""
            select c.project,c.id,c.question,c.payload from delivery_chat c join delivery_member m
            on c.project=m.project and c.account=m.account and m.accepted where c.account=?
            """,(row,i)->new Turn(new Link(row.getString(1),row.getString(2)),row.getString(3),parse(row.getString(4))),account);
        var parents=new HashMap<Link,String>();
        var allowed=new HashMap<String,Map<Long,String>>();
        for(var turn:turns) {
            String project=turn.link.project;
            try {
                var readable=allowed.computeIfAbsent(project,p->questions.readableRepositories(p,account));
                if(!questions.visibleHistory(project,turn.question,turn.payload,readable)) continue;
                boolean visible=true;
                for(var ref:turn.payload.path("deliveryTasks"))
                    if(!readableTask(new Link(project,ref.path("task").asText()),account)) {visible=false;break;}
                if(visible) parents.put(turn.link,turn.payload.path("followUp").path("previousId").asText(null));
            } catch(ResponseStatusException unavailable) { /* Omit inaccessible links. */ }
        }
        return parents;
    }
    private boolean readableTask(Link key,String account) {
        try {
            var scope=tasks.readScope(key.project,key.id,account);
            return scope.target()!=null && !scope.repair();
        } catch(ResponseStatusException unavailable) {return false;}
    }
    private static String root(Map<Link,String> parents,String project,String id) {
        if(project==null || id==null) return id;
        var seen=new HashSet<String>();
        while(seen.add(id)) {
            var key=new Link(project,id);
            if(!parents.containsKey(key)) return null;
            var next=parents.get(key);
            if(next==null) return id;
            id=next;
        }
        return null;
    }

    // Only live links owned by the session account can reveal an identifier. Old rows
    // lacking an owner digest require such a link even for inclusion in the totals.
    private static final String READ="""
        select t.recorded,t.payload,coalesce(c.project,d.project),p.name,
               coalesce(cast(m.conversation_id as varchar(36)),case when p.id is not null then c.id end),
               coalesce(b.job_id,case when p.id is not null then d.id end),
               exists(select 1 from delivery_inquiry_event e where e.event_id='retry' and e.payload=c.id)
        from model_trace t
        left join (select x.id,x.conversation_id from conversation_turn x join conversation v
                   on x.conversation_id=v.id where v.owner=?) m on t.turn_id=cast(m.id as varchar(36))
        left join delivery_chat c on c.id=t.turn_id and c.account=?
        left join brief_job b on b.job_id=t.turn_id and b.account=?
        left join delivery_task d on d.id=t.turn_id
        left join delivery_member a on a.project=coalesce(c.project,d.project) and a.account=? and a.accepted
        left join delivery_project p on p.id=a.project
        where t.owner_digest=? or (t.owner_digest is null and (m.id is not null or c.id is not null or b.job_id is not null))
        """;

    @GetMapping("/api/workbench/usage")
    Report usage(HttpServletRequest request,@RequestParam(required=false) Instant from,@RequestParam(required=false) Instant until,
                 @RequestParam(defaultValue="scene") Dimension group) {
        String account=Accounts.current(request);
        if(from!=null && until!=null && !from.isBefore(until)) throw new ResponseStatusException(BAD_REQUEST);
        var period=new Period(from,until);
        var totals=new Totals();
        var groups=new HashMap<Label,Totals>();
        Map<Link,String> parents=group==Dimension.conversation?conversations(account):Map.of();
        var visibleTasks=new HashMap<Link,Boolean>();
        // A worker killed after claiming the right to send cannot prove dispatch.
        // A persisted provider call takes precedence over this recovery marker.
        var uncertain=new HashSet<String>();
        var briefs=new HashMap<String,Context>();
        data.db.query("""
            select j.job_id,j.requested_at,j.state,nullif(j.space_id,'personal'),p.name
            from brief_job j left join delivery_member m on m.account=j.account and m.project=j.space_id and m.accepted
            left join delivery_project p on p.id=m.project where j.account=?
            """,row->{
            String id=row.getString(1);
            briefs.put(id,new Context(account,row.getString(4),row.getString(5),null,id));
            if("uncertain".equals(row.getString(3)) && period.includes(Instant.ofEpochMilli(row.getLong(2)))) uncertain.add(id);
        },account);
        data.db.query(READ,row->{
            var recorded=Instant.parse(row.getString(1));
            JsonNode trace=parse(row.getString(2));
            String project=row.getString(3);
            String conversation=root(parents,project,row.getString(5));
            String job=row.getString(6);
            if(group==Dimension.task && job!=null && project!=null &&
                !visibleTasks.computeIfAbsent(new Link(project,job),key->readableTask(key,account))) job=null;
            var context=new Context(account,project,row.getString(4),conversation,job);
            if("brief".equals(trace.path("scene").asText()))
                context=briefs.getOrDefault(trace.path("conversation").asText(),new Context(account,null,null,null,null));
            if(trace.path("calls").asInt()>0) uncertain.remove(context.job);
            boolean retry=trace.path("manualRetry").asBoolean() || row.getBoolean(7);
            totals.add(trace,recorded,period,retry);
            groups.computeIfAbsent(context.label(group,trace),k->new Totals()).add(trace,recorded,period,retry);
        },account,account,account,account,ModelPolicy.digest(account));
        for(String job:uncertain) {
            var context=briefs.get(job);
            var brief=json.createObjectNode().put("scene","brief").put("conversation",job).put("model","未知模型");
            totals.uncertain();
            groups.computeIfAbsent(context.label(group,brief),k->new Totals()).uncertain();
        }
        var rows=groups.entrySet().stream().filter(e->e.getValue().calls+e.getValue().cacheHits+e.getValue().unconfirmed>0)
            .map(e->new Group(e.getKey().key,e.getKey().label,e.getValue()))
            .sorted(Comparator.comparing(Group::label).thenComparing(Group::key)).toList();
        return new Report(totals,rows);
    }
}
