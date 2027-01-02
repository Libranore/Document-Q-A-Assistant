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
    record Result(List<Hit> hits,Metrics metrics,String notice,Map<Reference,Map<String,Integer>> ranks,
                  Map<String,String> coverage,boolean reranked) {}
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
    private final SearchFusion fusion;
    private final PrivateProjects projects;
    private final ProjectLibrary library;

    CandidateSearch(EvidenceSearch search,DeliveryDatabase data,ObjectMapper json,
                    @Value("${delivery.redis-url:redis://127.0.0.1:6379/0}") URI redis,
                    @Value("${delivery.search-cache:true}") boolean enabled,KeywordIndex keywords,
                    PrivateProjects projects,ProjectLibrary library,SemanticIndex semantic,SearchFusion fusion) {
        this.fusion=fusion;
        this.semantic=semantic;
        this.keywords=keywords;this.projects=projects;this.library=library;
        this.search=search;this.data=data;this.json=json;this.redis=redis;this.enabled=enabled;
    }
    String config() {return semantic.config()+"/fusion-v1-"+fusion.mode;}

    private static int redisTimeout() {
        return Math.max(1,(int)QuestionTools.remaining(java.time.Duration.ofMillis(300)).toMillis());
    }
    Result rank(String question,DecisionInquiry.Plan plan,List<Document> docs,Scope scope,boolean cache,Runnable recheckSources) {
        long start=System.nanoTime();
        QuestionTools.checkDeadline();
        // Every route, including cache restoration and reranking, sees this same allowlist.
        var authorized=docs.stream().filter(scope.filters::accepts)
            .filter(d->!scope.filters.strict() || scope.filters.selected(d.ref())).toList();
        boolean shared=authorized.stream().anyMatch(d->d.ref().kind()==SourceKind.SHARED);
        var membership=projects.require(scope.project,scope.member);
        // Pin the keyword index and semantic space together, even across a concurrent cutover.
        String slot=shared && (keywords.enabled() || semantic.enabled())?IndexRollout.active(data):"v1";
        var routes=new LinkedHashMap<String,List<Hit>>();
        var coverage=fusion.coverage();
        boolean cached=false;
        if(fusion.mode==SearchFusion.Mode.BASELINE) {
            routes.put("baseline",search.rank(question,plan,authorized,scope.filters));
        } else if(fusion.keyword) {
            if(shared && keywords.enabled()) {
                var candidates=keywords.candidates(slot,question,authorized,scope);
                if(!candidates.notice().isBlank()) coverage.put("keyword",candidates.notice());
                QuestionTools.checkDeadline();
                routes.put("keyword",KeywordTerms.locate(question,plan,candidates.documents(),scope.filters,
                    ()->search.rank(question,plan,authorized,scope.filters)));
            } else {
                var local=local(question,plan,authorized,scope,cache);
                cached=local.hit();
                routes.put("keyword",local.hits());
            }
        }
        if(fusion.semantic && shared && semantic.enabled() && !QuickLookup.quick(question)) {
            QuestionTools.checkDeadline();
            var result=semantic.locate(slot,question,plan,authorized,scope);
            routes.put("semantic",result.hits());
            if(!result.notice().isBlank()) coverage.put("semantic",result.notice());
        }
        QuestionTools.checkDeadline();
        if(fusion.relation) routes.put("relation",BusinessRelations.locate(question,plan,authorized,scope.filters));
        if(fusion.mode==SearchFusion.Mode.ADAPTIVE && !fusion.keyword &&
            routes.values().stream().allMatch(List::isEmpty)) {
            routes.put("baseline",search.rank(question,plan,authorized,scope.filters));
        }
        var ranking=fusion.combine(question,scope.filters,routes,coverage);
        // All remote reads must finish before the final document and membership checks.
        recheckSources.run();
        QuestionTools.checkDeadline();
        if(shared) {
            // Re-open the exact originals after external I/O. Do not trust source fields from ES.
            for(var doc:authorized) {
                var ref=doc.ref();
                if(ref.kind()!=SourceKind.SHARED) continue;
                QuestionTools.checkDeadline();
                var current=library.readable(scope.project,java.time.Instant.now(),ref);
                if(current.size()!=1 || !ref.sameVersion(current.get(0).ref()) || !doc.text().equals(current.get(0).text()))
                    throw new org.springframework.web.server.ResponseStatusException(org.springframework.http.HttpStatus.NOT_FOUND);
            }
        }
        if(!membership.equals(projects.require(scope.project,scope.member)))
            throw new org.springframework.web.server.ResponseStatusException(org.springframework.http.HttpStatus.NOT_FOUND);
        // Explicit shutdowns or outages are answer warnings. Absent optional services
        // are reported separately in coverage so legacy exact lookups stay concise.
        var notice=String.join("",coverage.values());
        if(shared && fusion.keyword && !keywords.enabled()) coverage.put("keyword","未配置关键词索引，已用本地查找。");
        if(shared && fusion.semantic && !semantic.enabled()) coverage.put("semantic","未启用语义空间。");
        var metrics=new Metrics(cached,cached?0:1,TimeUnit.NANOSECONDS.toMicros(System.nanoTime()-start));
        return new Result(ranking.hits(),metrics,notice,ranking.ranks(),coverage,ranking.reranked());
    }
    private record Local(List<Hit> hits,boolean hit) {}
    private Local local(String question,DecisionInquiry.Plan plan,List<Document> docs,Scope scope,boolean cache) {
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
                        return new Local(hits,true);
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
                return new Local(hits,false);
            } catch(JedisException ignored) { /* Redis is optional for retrieval. */ }
        }
        QuestionTools.checkDeadline();
        return new Local(search.rank(question,plan,docs,scope.filters),false);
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
