package local.workspace;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import java.util.regex.Pattern;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import redis.clients.jedis.Jedis;

/** Only a configured route can receive a payload. Read permission never implies a grant. */
@Component
public final class ModelPolicy {
    private static final Pattern SECRET = Pattern.compile(
        "(?iu)-----BEGIN [^-]*PRIVATE KEY|password|passwd|\\bpwd\\b|secret|token|api[_ -]?key|authorization|密码|口令|密钥|令牌|私钥"
        + "|\\b(?:basic|bearer)\\s+\\S+|(?:glpat-|gh[pousr]_|sk-|AKIA)[a-zA-Z0-9_-]{6,}|://[^/\\s]+:[^/\\s]+@"
        + "|\\beyJ[\\w-]+\\.[\\w-]+\\.[\\w-]+|未提交.{0,6}草稿|unsubmitted draft");
    private static final Pattern CODE = Pattern.compile(
        "(?iu)~~~|\\x60|\\b(?:class|interface|def|function|package|import|const|let|var|return|select|update|insert|delete|alter|drop|create|from|int|void)\\s+[\\w$*]+"
        + "|(?:diff --git|@@ -\\d+|源代码|源码)|\\.(?:java|py|jsx?|tsx?|go|cpp|rs|sql|sh|rb|kt|cs|php)\\b"
        + "|[;]|=>|&&|\\|\\||\\b\\w{1,100}\\s*\\(|\\b\\w+\\s*=(?!=)");
    private static final Pattern LOG = Pattern.compile(
        "(?iu)生产日志|\\.log\\b|\\b(?:INFO|ERROR|WARN|DEBUG|TRACE)\\b|\\d\\d:\\d\\d:\\d\\d|HTTP/\\d");
    private static final Pattern PRIVATE = Pattern.compile(
        "(?iu)[\\w.+-]{1,128}@[\\w.-]+|(?:\\d{1,3}\\.){3}\\d{1,3}|(?<!\\d)1\\d{10}(?!\\d)"
        + "|(?:user(?:name)?|uid|account|用户|账号)[\"']?\\s*[:=：]\\s*[\"']?[^\\s,;\"'}]+");
    public static final class Denied extends RuntimeException {
        public final long delay;
        Denied(String reason,long delay) {super(reason);this.delay=delay;}
    }
    private static Denied deny(String reason) {return new Denied(reason,0);}
    private final ObjectMapper json;
    public final String model;
    public final String url;
    private final String key;
    private final String grants;
    private final URI redis;
    private final String bucket;
    private final int userLimit,projectSpend,background,documents;
    private final int limit,window,context,concurrency,spend;
    public final int output,timeout;
    ModelPolicy(ObjectMapper json, @Value("${manual.model.url:}") String url,
            @Value("${manual.model.name:}") String model,@Value("${manual.model.key:}") String key,
            @Value("${manual.model.grants:}") String grants,
            @Value("${delivery.redis-url:}") String redis,@Value("${delivery.model-limit:60}") int limit,
            @Value("${delivery.model-window-ms:60000}") int window,
            @Value("${manual.model.context:160000}") int context,@Value("${manual.model.output:4096}") int output,
            @Value("${manual.model.timeout:20000}") int timeout,@Value("${manual.model.concurrency:8}") int concurrency,
            @Value("${delivery.model-user-limit:${delivery.model-limit:60}}") int userLimit,
            @Value("${delivery.model-project-spend:${manual.model.spend:1000000}}") int projectSpend,
            @Value("${manual.model.background-concurrency:2}") int background,
            @Value("${manual.model.document-concurrency:2}") int documents,
            @Value("${manual.model.spend:1000000}") int spend) {
        if(Math.min(Math.min(limit,window),Math.min(context,output))<1 || concurrency<1 || spend<1 ||
                timeout<1 || timeout>40000 || context>2000000 || output>32768) throw new IllegalArgumentException("Invalid model limits");
        this.json=json;this.url=url;this.model=model;this.key=key;this.grants=grants;
        this.limit=limit;this.window=window;this.context=context;this.output=output;
        if(userLimit<1 || projectSpend<1 || background<1 || documents<1) throw new IllegalArgumentException("Invalid capacity");
        this.userLimit=userLimit;this.projectSpend=projectSpend;this.background=background;this.documents=documents;
        this.timeout=timeout;this.concurrency=concurrency;this.spend=spend;
        this.redis=redis.isBlank()?null:URI.create(redis);
        bucket="delivery:model:"+digest(url+"\0"+key);
    }
    public static String digest(String text) {
        try {return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8)));}
        catch(Exception e) {throw new IllegalStateException();}
    }
    public void configure(ProcessBuilder worker) {
        worker.environment().putAll(Map.of("MANUAL_MODEL_URL",url,"MANUAL_MODEL_KEY",key,"MANUAL_MODEL_NAME",model));
    }

    // One grant must cover the entire request. The projects shortcut is confined to local fixtures.
    private int price(String space,Set<String> kinds) {
        if(key.isBlank() || model.isBlank() || url.isBlank()) throw deny("configuration");
        URI endpoint=URI.create(url);
        boolean local="127.0.0.1".equals(endpoint.getHost()) || "[::1]".equals(endpoint.getHost());
        if(endpoint.getHost()==null || endpoint.getUserInfo()!=null || endpoint.getFragment()!=null || endpoint.getQuery()!=null ||
            !(local && "http".equals(endpoint.getScheme()) || "https".equals(endpoint.getScheme()))) throw deny("provider");
        for(String rule:grants.split(";")) {
            var grant=rule.strip().split("\\|");
            if(grant.length!=5 || !url.equals(grant[0]) || !model.equals(grant[1])) continue;
            if(!space.equals(grant[2]) && !(local && !space.equals("personal") && grant[2].equals("projects"))) continue;
            if(!Arrays.asList(grant[3].split(",")).containsAll(kinds)) continue;
            try {
                int price=Integer.parseInt(grant[4]);
                if(price>0 || local && price==0) return price;
            } catch(NumberFormatException ignored) { /* No confirmed price. */ }
            throw deny("price");
        }
        throw deny("policy");
    }

    public Lease authorize(String space,String kind,String system,JsonNode input,String account,Set<String> projects) {
        var kinds=new HashSet<>(Set.of(kind));
        String raw=input.toString();
        if(raw.length()>context) throw deny("context");
        StringBuilder text=new StringBuilder();
        collect(input,text);
        String content=text.toString();
        if(SECRET.matcher(content).find() || content.contains(key)) throw deny("sensitive");
        boolean logs=LOG.matcher(content).find() || PRIVATE.matcher(content).find();
        if(logs) kinds.add("log");
        if(CODE.matcher(content).find()) kinds.add("code");
        int rate=price(space,kinds);
        raw=redact(input.deepCopy()).toString();
        long bytes=(system+raw).getBytes(StandardCharsets.UTF_8).length;
        if(bytes>context) throw deny("context");
        long reserve=(bytes+output+256)*rate;
        if(reserve>spend || (!projects.isEmpty() && reserve>projectSpend)) throw deny("spend");
        return new Lease(raw,reserve,rate,kind,account,projects);
    }
    private void collect(JsonNode node,StringBuilder text) {
        if(node.isObject()) node.fields().forEachRemaining(e->{
            text.append(e.getKey()).append(':');collect(e.getValue(),text);
        });
        else if(node.isArray()) node.forEach(child->collect(child,text));
        else text.append(node.asText()).append('\n');
    }
    private JsonNode redact(JsonNode node) {
        if(node.isTextual()) return json.getNodeFactory().textNode(PRIVATE.matcher(node.textValue()).replaceAll("[已脱敏]"));
        if(node instanceof com.fasterxml.jackson.databind.node.ObjectNode object)
            object.fields().forEachRemaining(e->{
                // Free-form requirement text can also appear as an object key.
                if(PRIVATE.matcher(e.getKey()).find()) throw deny("sensitive");
                e.setValue(redact(e.getValue()));
            });
        if(node instanceof com.fasterxml.jackson.databind.node.ArrayNode array)
            for(int i=0;i<array.size();i++) array.set(i,redact(array.get(i)));
        return node;
    }

    // Redis time avoids cross-host clock skew. A crashed caller cannot retain a slot forever.
    private static final String RESERVE="""
        local now=redis.call('TIME')
        local ms=now[1]*1000+math.floor(now[2]/1000)
        for i=2,3 do
          redis.call('ZREMRANGEBYSCORE',KEYS[i],'-inf',ms)
          local cap=tonumber(ARGV[i==2 and 3 or 8])
          if redis.call('ZCARD',KEYS[i])>=cap then return -2 end
        end
        for i=4,#KEYS do
          local used=tonumber(redis.call('GET',KEYS[i]) or '0')
          local cost=i==4 and 1 or tonumber(ARGV[4])
          if used+cost>tonumber(ARGV[i==4 and 9 or 10]) then
            return math.max(1,redis.call('PTTL',KEYS[i]))
          end
        end
        local n=tonumber(redis.call('HGET',KEYS[1],'calls') or '0')
        local spent=tonumber(redis.call('HGET',KEYS[1],'spent') or '0')
        if n>=tonumber(ARGV[1]) or spent+tonumber(ARGV[4])>tonumber(ARGV[5]) then
          return math.max(1,redis.call('PTTL',KEYS[1]))
        end
        redis.call('HINCRBY',KEYS[1],'calls',1)
        redis.call('HINCRBY',KEYS[1],'spent',ARGV[4])
        if n==0 then redis.call('PEXPIRE',KEYS[1],ARGV[2]) end
        for i=4,#KEYS do
          local cost=i==4 and 1 or tonumber(ARGV[4])
          if redis.call('INCRBY',KEYS[i],cost)==cost then redis.call('PEXPIRE',KEYS[i],ARGV[2]) end
        end
        for i=2,3 do
          redis.call('ZADD',KEYS[i],ms+tonumber(ARGV[6]),ARGV[7])
          redis.call('PEXPIRE',KEYS[i],90000)
        end
        return 0
        """;
    public final class Lease implements AutoCloseable {
        public final String content;
        public final long reserved;
        final int rate;
        final String owner;
        private final String slot=UUID.randomUUID().toString();
        private boolean released;
        private final String lane;
        private Lease(String content,long reserve,int rate,String kind,String account,Set<String> projects) {
            String group=switch(kind) {case "brief" -> "background";case "document" -> "documents";default -> "interactive";};
            lane="delivery:model:slots:"+group;
            int ceiling=switch(group) { case "background" -> background; case "documents" -> documents; default -> concurrency; };
            int global=group.equals("interactive")?concurrency:concurrency-1;
            var keys=new ArrayList<>(List.of(bucket+":budget","delivery:model:inflight",lane,
                "delivery:model:user:"+digest(account)));
            for(String project:projects) keys.add("delivery:model:project:"+digest(project));
            this.content=content;this.reserved=reserve;
            this.rate=rate;this.owner=digest(account);
            if(redis==null) throw deny("quota-unavailable");
            long result;
            try(var client=new Jedis(redis,400,400)) {
                result=(Long)client.eval(RESERVE,keys,
                    List.of(""+limit,""+window,""+global,""+reserve,""+spend,""+(timeout+5000),slot,""+ceiling,""+userLimit,""+projectSpend));
            } catch(RuntimeException failure) {throw deny("quota-unavailable");}
            if(result==-2) throw deny("busy");
            if(result!=0) throw new Denied("quota-wait",result);
        }
        public void close() {
            if(released) return;
            released=true;
            try(var client=new Jedis(redis,400,400)) {client.zrem("delivery:model:inflight",slot);client.zrem(lane,slot);}
            catch(RuntimeException ignored) { /* The slot expires. Never refund a possibly billed call. */ }
        }
    }
}
