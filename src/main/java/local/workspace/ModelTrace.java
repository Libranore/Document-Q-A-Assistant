package local.workspace;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletResponse;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.FORBIDDEN;

@RestController
public final class ModelTrace {
    private final JdbcClient db;
    private final ObjectMapper json;
    private final ModelPolicy policy;
    private final String opsKey;
    private final PersonalScope scope;
    ModelTrace(JdbcClient db,ObjectMapper json,ModelPolicy policy,PersonalScope scope,@Value("${manual.model.ops-key:}") String opsKey) {
        this.db=db;this.json=json;this.policy=policy;this.opsKey=opsKey;this.scope=scope;
    }

    @GetMapping("/api/diagnostics/turns/{turn}")
    List<JsonNode> diagnostics(@PathVariable UUID turn,
            @RequestHeader(value="X-Diagnostic-Key",defaultValue="") String key,HttpServletResponse response) {
        requireDiagnostics(key,response);
        return db.sql("select payload from model_trace where turn_id=? order by recorded desc")
                .param(turn.toString()).query(String.class).list().stream().map(this::parse).toList();
    }
    public void requireDiagnostics(String key,HttpServletResponse response) {
        response.setHeader("Cache-Control","no-store");
        if(opsKey.length()<32 || !MessageDigest.isEqual(key.getBytes(StandardCharsets.UTF_8),opsKey.getBytes(StandardCharsets.UTF_8)))
            throw new ResponseStatusException(FORBIDDEN);
    }

    private JsonNode parse(String row) {
        try {return json.readTree(row);}
        catch(java.io.IOException failure) {throw new IllegalStateException("Invalid trace");}
    }
    public Run begin(String scene,String turn,String conversation) {return new Run(scene,turn,conversation);}

    public final class Run {
        private final long start=System.nanoTime();
        private final String turn;
        private final List<Map<String,Object>> stages=new ArrayList<>();
        private final Map<String,Object> data=new LinkedHashMap<>();
        private int calls;
        private long reserved;
        private String owner;
        private final List<Map<String,Object>> requests=new ArrayList<>();
        private Run(String scene,String turn,String conversation) {
            this.turn=turn;
            data.put("turn",turn);
            data.put("conversation",conversation);
            data.put("scene",scene);
            data.put("model",policy.model);
            data.put("endpointId",ModelPolicy.digest(policy.url));
            data.put("maxTokens",policy.output);
            data.put("timeoutMs",policy.timeout);
            data.put("versions",Map.of("policy","outbound-1","prompt",scene+"-1","context","scope-1",
                "retrieval","project".equals(scene)?"project-4":scene+"-1","tools","java-3","rules",scene+"-1"));
            data.put("tokens",null);
            data.put("cost",null);
        }
        private long elapsed() {return (System.nanoTime()-start)/1000000;}
        public Run owner(String account) {
            owner=ModelPolicy.digest(account);
            return this;
        }
        public void manualRetry() {data.put("manualRetry",true);}
        public void stage(String stage) {
            stages.add(Map.of("stage",stage,"elapsedMs",elapsed()));
            if(calls>0 && Set.of("model-complete","retry","timeout","model-error").contains(stage))
                requests.get(calls-1).put("result",stage);
        }
        public void call(ModelPolicy.Lease lease,String prompt) {call(lease,prompt,false);}
        public void call(ModelPolicy.Lease lease,String prompt,boolean retry) {
            calls++;
            owner=lease.owner;
            var request=new LinkedHashMap<String,Object>();
            request.put("rateMicros",lease.rate);
            request.put("retry",retry);
            request.put("at",Instant.now().toString());
            requests.add(request);
            reserved+=lease.reserved;
            data.put("promptId",ModelPolicy.digest(prompt));
            stage("model");
        }
        public void usage(JsonNode value) {
            if(!value.isIntegralNumber() || !value.canConvertToLong()) return;
            long tokens=value.longValue();
            if(tokens>=0 && calls>0) requests.get(calls-1).put("tokens",tokens);
            if(tokens>=0 && calls==1) data.put("tokens",tokens);
            if(calls>1) data.put("tokens",null);
        }
        // Record the last completed search. Hash material identities per turn and
        // bound each stage so a missing identifier never implies a complete search.
        public void coverage(boolean strict, Map<String,List<String>> sources) {
            var stages=new LinkedHashMap<String,Object>();
            stages.put("strict",strict);
            sources.forEach((stage,ids)->{
                var unique=ids.stream().distinct().limit(129).toList();
                stages.put(stage,unique.stream().limit(128).map(id->ModelPolicy.digest(turn+":"+id)).toList());
                if(unique.size()>128) stages.put(stage+"Limited",true);
            });
            data.put("coverage",stages);
        }
        public void finish(String outcome,boolean partial,List<String> references) {
            data.put("calls",calls);
            data.put("reservedMicros",reserved);
            data.put("possiblyBilled",calls>0 && !outcome.equals("complete"));
            data.put("stages",stages);
            data.put("elapsedMs",elapsed());
            data.put("outcome",outcome);
            data.put("partial",partial);
            data.put("references",references.stream().map(ModelPolicy::digest).distinct().toList());
            data.put("requests",requests);
            if(scope.multiUser() && owner!=null) {
                db.sql("insert into model_trace(turn_id,recorded,payload,owner_digest) values(?,?,?,?)")
                    .params(turn,Instant.now().toString(),json.valueToTree(data).toString(),owner).update();
            } else db.sql("insert into model_trace(turn_id,recorded,payload) values(?,?,?)")
                .params(turn,Instant.now().toString(),json.valueToTree(data).toString()).update();
        }
    }
}
