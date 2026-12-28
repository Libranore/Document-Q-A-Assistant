package local.workspace.delivery;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.URI;
import java.util.*;
import java.util.concurrent.TimeUnit;
import local.workspace.ManualMarkdown;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import redis.clients.jedis.Jedis;
import redis.clients.jedis.exceptions.JedisException;
import static local.workspace.delivery.ApprovalHistory.*;
import static local.workspace.delivery.EvidenceSearch.*;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class CandidateSearch {
    record Metrics(boolean hit,int searches,long micros) {}
    record Result(List<Hit> hits,Metrics metrics,String notice) {}
    record Range(int start,int end) {}
    record Candidate(int documentIndex,Range passage,double score,List<Range> conditions) {}
    record Scope(String project,String member,String time,boolean online,ProjectEvidence.Scope filters) {}
    private final EvidenceSearch search;
    private final DeliveryDatabase data;
    private final ObjectMapper json;
    private final URI redis;
    private final boolean enabled;
    private final KeywordIndex keywords;
    private final SemanticIndex semantic;
    private final PrivateProjects projects;
    private final ProjectLibrary library;

    CandidateSearch(EvidenceSearch search,DeliveryDatabase data,ObjectMapper json,
                    @Value("${delivery.redis-url:redis://127.0.0.1:6379/0}") URI redis,
                    @Value("${delivery.search-cache:true}") boolean enabled,KeywordIndex keywords,
                    PrivateProjects projects,ProjectLibrary library,SemanticIndex semantic) {
        this.semantic=semantic;
        this.keywords=keywords;this.projects=projects;this.library=library;
        this.search=search;this.data=data;this.json=json;this.redis=redis;this.enabled=enabled;
    }
    String config() {return semantic.config();}

    private static int redisTimeout() {
        return Math.max(1,(int)QuestionTools.remaining(java.time.Duration.ofMillis(300)).toMillis());
    }
    Result rank(String question,DecisionInquiry.Plan plan,List<Document> docs,Scope scope,boolean cache) {
        QuestionTools.checkDeadline();
        if((keywords.enabled() || semantic.enabled()) && docs.stream().anyMatch(doc->doc.ref().kind()==SourceKind.SHARED)) {
            long start=System.nanoTime();
            var membership=projects.require(scope.project,scope.member);
            var candidates=keywords.enabled()?keywords.candidates(question,docs,scope):new KeywordIndex.Candidates(docs,"");
            var hits=KeywordTerms.locate(question,plan,candidates.documents(),scope.filters,()->search.rank(question,plan,docs,scope.filters));
            String notice=candidates.notice();
            if(hits.isEmpty() && semantic.enabled()) {
                var extra=semantic.locate(question,plan,docs,scope);
                hits=extra.hits();
                notice+=extra.notice();
            }
            QuestionTools.checkDeadline();
            // Re-open the exact originals after external I/O. Do not trust source fields from ES.
            for(var doc:docs) {
                var ref=doc.ref();
                if(ref.kind()!=SourceKind.SHARED) continue;
                var current=library.readable(scope.project,java.time.Instant.now(),ref);
                if(current.size()!=1 || !ref.sameVersion(current.get(0).ref()) || !doc.text().equals(current.get(0).text()))
                    throw new org.springframework.web.server.ResponseStatusException(org.springframework.http.HttpStatus.NOT_FOUND);
            }
            if(!membership.equals(projects.require(scope.project,scope.member)))
                throw new org.springframework.web.server.ResponseStatusException(org.springframework.http.HttpStatus.NOT_FOUND);
            return new Result(hits,new Metrics(false,1,TimeUnit.NANOSECONDS.toMicros(System.nanoTime()-start)),notice);
        }
        long start=System.nanoTime();
        if(enabled && cache) {
            // Candidate offsets are meaningful only within this ordered set of authorized originals.
            String key=key(question,plan,docs,scope);
            try(var client=new Jedis(redis,redisTimeout(),redisTimeout())) {
                String encoded=client.get(key);
                QuestionTools.checkDeadline();
                if(encoded!=null) {
                    try {
                        List<Candidate> candidates=json.readValue(encoded,new TypeReference<>(){});
                        var hits=candidates.stream().map(c->restore(c,docs)).toList();
                        return result(hits,true,start);
                    } catch(JsonProcessingException | IllegalArgumentException | IndexOutOfBoundsException | NullPointerException ignored) {
                        // Treat unreadable coordinates as a cache miss.
                    }
                }
                var hits=search.rank(question,plan,docs,scope.filters);
                var positions=new HashMap<Reference,Integer>();
                for(int i=0;i<docs.size();i++) positions.put(docs.get(i).ref(),i);
                var candidates=hits.stream().map(hit->new Candidate(positions.get(hit.document().ref().range(null,null)),
                    range(hit.document()),hit.score(),hit.conditions().stream().map(CandidateSearch::range).toList())).toList();
                String value=encode(candidates);
                try {
                    client.getConnection().setSoTimeout(redisTimeout());
                    client.setex(key,90,value);
                }
                catch(JedisException ignored) { /* The completed search remains usable. */ }
                return result(hits,false,start);
            } catch(JedisException ignored) { /* Redis is optional for retrieval. */ }
        }
        QuestionTools.checkDeadline();
        return result(search.rank(question,plan,docs,scope.filters),false,start);
    }
    void rebuild(String project,List<Document> docs) {
        data.tx.executeWithoutResult(tx->{
            search.rebuild(docs);
            data.db.update("update delivery_project set index_revision=index_revision+1 where id=?",project);
            library.rebuildKeywords(project);
        });
    }
    private String key(String question,DecisionInquiry.Plan plan,List<Document> docs,Scope scope) {
        var versions=docs.stream().map(doc->digest(encode(doc))).toList();
        var revision=data.db.queryForObject("""
            select p.index_revision,c.generation from delivery_project p left join delivery_connection c
            on c.project=p.id and c.account=? where p.id=?
            """,(r,i)->List.of(r.getLong(1),Objects.toString(r.getString(2),"")),scope.member,scope.project);
        return "delivery:candidates:v2:"+digest(encode(List.of(CONFIG,scope,revision,question,plan,versions)));
    }
    private String encode(Object value) {
        try {return json.writeValueAsString(value);}
        catch(JsonProcessingException e) {throw new IllegalStateException(e);}
    }
    private static Result result(List<Hit> hits,boolean hit,long start) {
        return new Result(hits,new Metrics(hit,hit?0:1,TimeUnit.NANOSECONDS.toMicros(System.nanoTime()-start)),"");
    }
    private static Range range(Document passage) {return new Range(passage.ref().start(),passage.ref().end());}
    private static Hit restore(Candidate candidate,List<Document> docs) {
        var doc=docs.get(candidate.documentIndex);
        var lines=ManualMarkdown.evidenceLines(doc.text());
        return new Hit(passage(doc,lines,candidate.passage),candidate.score,candidate.conditions.stream().map(r->passage(doc,lines,r)).toList());
    }
    private static Document passage(Document doc,List<ManualMarkdown.EvidenceLine> lines,Range range) {
        var line=lines.stream().filter(s->s.start()==range.start && s.end()==range.end && doc.context().accepts(s.start()))
            .findFirst().orElseThrow(()->new IllegalArgumentException("stale passage"));
        return new Document(doc.ref().range(range.start,range.end),line.text(),doc.reviews(),doc.fileUrl(),
            doc.mrUrl(),doc.context().passage(range.start),line.heading());
    }
}
