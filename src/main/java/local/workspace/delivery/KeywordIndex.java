package local.workspace.delivery;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.URI;
import java.net.http.*;
import java.time.Duration;
import java.util.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.GATEWAY_TIMEOUT;
import static local.workspace.delivery.ApprovalHistory.*;
import static local.workspace.delivery.EvidenceSearch.digest;

/** The search cluster only receives derived terms, never account names, raw text or source labels. */
@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
final class KeywordIndex {
    private static final String PATH="/workbench-keyword-";
    private static final int LIMIT=512;
    private final ObjectMapper json;
    private final HttpClient client;
    private final String endpoint,key;
    private volatile String initialized;
    private final DeliveryDatabase data;

    KeywordIndex(DeliveryDatabase data,ObjectMapper json,@Value("${keyword.url:}") String endpoint,@Value("${keyword.api-key:}") String key) {
        this.data=data;
        this.json=json;
        this.endpoint=endpoint.strip().replaceFirst("/$","");
        this.key=key;
        this.client=HttpClient.newBuilder().connectTimeout(Duration.ofMillis(500)).build();
    }

    boolean enabled() {return !endpoint.isBlank();}
    private HttpResponse<String> request(String slot,String method,String path,Object payload,int timeout) throws Exception {
        var url=URI.create(endpoint);
        if(url.getHost()==null || url.getUserInfo()!=null || !url.getPath().isEmpty() ||
                url.getQuery()!=null || url.getFragment()!=null ||
                !("https".equals(url.getScheme()) || "http".equals(url.getScheme()) &&
                    Set.of("127.0.0.1","[::1]").contains(url.getHost()))) throw new IOException();
        var builder=HttpRequest.newBuilder(URI.create(endpoint+PATH+slot+path))
            .header("Content-Type","application/json");
        if(!key.isBlank()) builder.header("Authorization","ApiKey "+key);
        var body=payload==null?HttpRequest.BodyPublishers.noBody():HttpRequest.BodyPublishers.ofByteArray(json.writeValueAsBytes(payload));
        builder.timeout(QuestionTools.remaining(Duration.ofMillis(timeout)));
        return client.send(builder.method(method,body).build(),HttpResponse.BodyHandlers.ofString());
    }

    synchronized void initialize(String slot) throws Exception {
        if(slot.equals(initialized)) return;
        var type=Map.of("type","keyword");
        var mapping=Map.of("mappings",Map.of("dynamic","strict","properties",Map.of("signature",type,"terms",type)));
        var response=request(slot,"PUT","",mapping,5000);
        if(response.statusCode()!=200 &&
            !"resource_already_exists_exception".equals(json.readTree(response.body()).at("/error/type").asText()))
            throw new IOException("Keyword index unavailable");
        initialized=slot;
    }

    private static String id(String project,String document,int version) {
        return digest(project+"|"+document+"|"+version);
    }

    void replace(String project,KeywordEvents.Event event,String body) throws Exception {
        String slot=IndexRollout.active(data);
        initialize(slot);
        store(slot,id(project,event.document(),event.version()),event.generation(),body,true);
    }

    void stage(String slot,String project,String document,int version,long generation,String body) throws Exception {
        store(slot,id(project,document,version),generation,body,false);
    }

    private void store(String slot,String identity,long generation,String body,boolean wait) throws Exception {
        // A persistent empty document, not an expiring ES delete, fences late old generations.
        var terms=body==null?Set.<String>of():KeywordTerms.tokens(body);
        var payload=terms.isEmpty()?Map.of():Map.of("signature",digest(identity+body),"terms",terms);
        var response=request(slot,"PUT","/_doc/"+identity+"?version_type=external_gte&version="+generation+
            (wait?"&refresh=wait_for":""),payload,4500);
        if(response.statusCode()!=200 && response.statusCode()!=201) {
            if(response.statusCode()==404) initialized=null;
            throw new IOException("Keyword version not stored");
        }
    }

    void refresh(String slot) throws Exception {
        var result=request(slot,"POST","/_refresh",null,5000);
        if(result.statusCode()!=200 || json.readTree(result.body()).at("/_shards/failed").asInt(-1)!=0)
            throw new IOException();
    }

    // Check the actual stored fields and external generation, including empty tombstones.
    void verify(String slot,List<IndexRollout.Source> sources) throws Exception {
        var ids=sources.stream().map(s->id(s.project(),s.document(),s.version())).toList();
        var response=request(slot,"POST","/_mget",Map.of("ids",ids),5000);
        var docs=json.readTree(response.body()).path("docs");
        if(response.statusCode()!=200 || docs.size()!=sources.size()) throw new IOException();
        for(int i=0;i<ids.size();i++) {
            var doc=docs.get(i);
            var source=sources.get(i);
            String identity=ids.get(i);
            if(!doc.path("found").asBoolean() || !identity.equals(doc.path("_id").asText())
                    || doc.path("_version").asLong()!=source.generation()) throw new IOException();
            var saved=doc.path("_source");
            if(!saved.isObject()) throw new IOException();
            if(source.body()==null) {
                if(!saved.isEmpty()) throw new IOException();
            } else {
                var actual=new HashSet<String>();
                saved.path("terms").forEach(t->actual.add(t.asText()));
                if(!digest(identity+source.body()).equals(saved.path("signature").asText())
                    || !KeywordTerms.tokens(source.body()).equals(actual)) throw new IOException();
            }
        }
    }

    record Candidates(List<Document> documents,String notice) {}

    Candidates candidates(String slot,String question,List<Document> documents,CandidateSearch.Scope scope) {
        var allowed=new LinkedHashMap<String,Document>();
        for(var doc:documents) {
            var ref=doc.ref();
            if(ref.kind()==SourceKind.SHARED) allowed.put(id(scope.project(),ref.blob(),ref.sourceNumber()),doc);
        }
        if(allowed.isEmpty()) return new Candidates(documents,"");
        String business=scope.filters().business();
        if(allowed.size()>LIMIT || business!=null && !business.isBlank()) return limited(documents);
        var permitted=allowed.entrySet().stream().map(row->digest(row.getKey()+row.getValue().text())).toList();
        // Filter exact project + source + version + body before scoring. Non-scoring matches
        // prove coverage of this authorized set, including when there are no matching terms.
        var query=Map.of("bool",Map.of("filter",Map.of("terms",Map.of("signature",permitted)),
            "should",Map.of("terms",Map.of("terms",KeywordTerms.tokens(question))),"minimum_should_match",0));
        try {
            var response=request(slot,"POST","/_search",Map.of("query",query,"_source",false,"size",allowed.size()),1000);
            if(response.statusCode()==504 && QuestionTools.active())
                throw new ResponseStatusException(GATEWAY_TIMEOUT);
            if(response.statusCode()!=200) return limited(documents);
            var result=json.readTree(response.body());
            var hits=result.at("/hits/hits");
            if(result.path("timed_out").asBoolean(true) || result.at("/_shards/failed").asInt(-1)!=0
                || !hits.isArray() || hits.size()!=allowed.size()) return limited(documents);
            var matched=new ArrayList<Document>();
            for(JsonNode hit:hits) {
                var doc=allowed.remove(hit.path("_id").asText());
                if(doc==null || !hit.path("_score").isNumber()) return limited(documents);
                if(hit.get("_score").asDouble()>0) matched.add(doc);
            }
            for(var doc:documents) if(doc.ref().kind()!=SourceKind.SHARED) matched.add(doc);
            return new Candidates(matched,"");
        } catch(ResponseStatusException timeout) {
            throw timeout;
        } catch(Exception failed) {
            if(failed instanceof HttpTimeoutException && QuestionTools.active())
                throw new ResponseStatusException(GATEWAY_TIMEOUT);
            if(failed instanceof InterruptedException) Thread.currentThread().interrupt();
            return limited(documents);
        }
    }

    private static Candidates limited(List<Document> documents) {
        return new Candidates(documents,"关键词索引覆盖不足，已限制为当前可核对的原文。");
    }
}
