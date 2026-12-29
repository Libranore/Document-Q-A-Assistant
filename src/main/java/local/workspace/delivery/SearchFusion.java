package local.workspace.delivery;

import java.time.Duration;
import java.util.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import static local.workspace.delivery.ApprovalHistory.*;
import static local.workspace.delivery.EvidenceSearch.*;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
final class SearchFusion {
    enum Mode { BASELINE, KEYWORD, SEMANTIC, RELATION, UNION, RRF, ADAPTIVE }
    final Mode mode;
    final boolean keyword,semantic,relation,rerank;
    private final Map<String,String> disabled=new LinkedHashMap<>();

    SearchFusion(@Value("${fusion.mode:adaptive}") String name,
                 @Value("${fusion.keyword-enabled:true}") boolean keyword,
                 @Value("${fusion.semantic-enabled:true}") boolean semantic,
                 @Value("${fusion.relation-enabled:true}") boolean relation,
                 @Value("${fusion.rerank-enabled:true}") boolean rerank) {
        mode=Mode.valueOf(name.toUpperCase(Locale.ROOT));
        boolean combined=mode==Mode.UNION || mode==Mode.RRF || mode==Mode.ADAPTIVE;
        this.keyword=keyword && (combined || mode==Mode.KEYWORD);
        this.semantic=semantic && (combined || mode==Mode.SEMANTIC);
        this.relation=relation && (combined || mode==Mode.RELATION);
        this.rerank=rerank && mode==Mode.ADAPTIVE;
        if(!keyword) disabled.put("keyword","关键词检索已停用。");
        if(!semantic) disabled.put("semantic","语义检索已停用。");
        if(!relation) disabled.put("relation","业务关联已停用。");
        if(!rerank) disabled.put("rerank","重排已停用。");
    }

    Map<String,String> coverage() {return new LinkedHashMap<>(disabled);}

    record Ranking(List<Hit> hits,Map<Reference,Map<String,Integer>> ranks,boolean reranked) {}

    private static double reciprocal(Map<String,Integer> positions) {
        double value=0;
        for(int rank:positions.values()) value+=1.0/(60+rank);
        return value;
    }

    Ranking combine(String question,ProjectEvidence.Scope scope,Map<String,List<Hit>> routes,
                    Map<String,String> coverage) {
        var originals=new LinkedHashMap<Reference,Hit>();
        var ranks=new LinkedHashMap<Reference,Map<String,Integer>>();
        for(var route:routes.entrySet()) {
            int position=0;
            for(var hit:route.getValue()) {
                var ref=hit.document().ref();
                originals.putIfAbsent(ref,hit);
                ranks.computeIfAbsent(ref,k->new LinkedHashMap<>()).putIfAbsent(route.getKey(),++position);
            }
        }
        var hits=new ArrayList<>(originals.values());
        boolean multiple=routes.values().stream().filter(list->!list.isEmpty()).count()>1;
        // Rank scores only determine order. Keep the original passage, conditions and
        // evidence scores for the existing independent approval and conflict checks.
        if(multiple && (mode==Mode.RRF || mode==Mode.ADAPTIVE))
            hits.sort(Comparator.comparingDouble((Hit h)->reciprocal(ranks.get(h.document().ref()))).reversed());
        boolean reranked=false;
        if(rerank && multiple && hits.size()>1 && !QuickLookup.quick(question) &&
            (question.length()>=7 || QuickLookup.analysis(question))) {
            var budget=Duration.ofMillis(25);
            if(hits.size()>64 || QuestionTools.remaining(budget).compareTo(budget)<0)
                coverage.put("rerank","重排预算不足，保留融合顺序。");
            else {
                var terms=words(normalize(question));
                var scores=new HashMap<Reference,Double>();
                for(var hit:hits) {
                    var doc=hit.document();
                    String text=normalize(doc.heading()+" "+doc.text());
                    double overlap=terms.stream().filter(text::contains).count();
                    // A broad tag can vote in every route. Prefer a passage covering
                    // the actual question over a consensus on the tag alone.
                    double fraction=overlap/Math.max(1,terms.size());
                    double score=reciprocal(ranks.get(doc.ref()))+(fraction>=0.5?fraction:0);
                    scores.put(doc.ref(),score);
                }
                hits.sort(Comparator.comparingDouble((Hit h)->scores.get(h.document().ref())).reversed());
                reranked=true;
            }
        }
        if("prefer".equals(scope.mode())) hits.sort(Comparator.comparing(h->!scope.selected(h.document().ref())));
        return new Ranking(List.copyOf(hits),ranks,reranked);
    }
}
