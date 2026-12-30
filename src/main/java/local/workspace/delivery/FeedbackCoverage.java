package local.workspace.delivery;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.*;
import java.util.stream.Stream;
import local.workspace.ModelPolicy;
import local.workspace.ModelTrace;
import static local.workspace.delivery.ApprovalHistory.*;

final class FeedbackCoverage {
    private static String material(Reference ref) {
        if (ref.kind()==SourceKind.SHARED) return "doc:"+ref.blob()+":"+ref.sourceNumber();
        if (ref.kind()==SourceKind.MERGE_REQUEST && ref.repositoryId()!=null)
            return "mr:"+ref.repositoryId()+":"+ref.mr()+":"+ref.sha();
        return null;
    }

    private static List<String> keys(Stream<Reference> refs) {
        return refs.map(FeedbackCoverage::material).filter(Objects::nonNull).distinct().limit(129).toList();
    }

    // Only inspect the results already authorized for this step. Diagnostics must
    // never issue a fresh lookup or extend the question's original scope.
    static void capture(ModelTrace.Run trace, ProjectEvidence.Scope scope, List<Document> sources,
                        List<Document> scoped, CandidateSearch.Result ranked, List<Reference> citations) {
        trace.coverage(scope!=null && scope.strict(), Map.of(
            "readable", keys(sources.stream().map(Document::ref)),
            "scoped", keys(scoped.stream().map(Document::ref)),
            "retrieved", keys(ranked.ranks().keySet().stream()),
            "ranked", keys(ranked.hits().stream().map(hit->hit.document().ref())),
            "cited", keys(citations.stream())));
    }

    static Map<String,String> path(JsonNode trace, JsonNode evidence) {
        var coverage=trace.path("coverage");
        if (evidence==null || !coverage.isObject()) return Map.of();
        var result=new LinkedHashMap<String,String>();
        String identity=evidence.hasNonNull("document")
            ? "doc:"+evidence.path("document").asText()+":"+evidence.path("version").asInt()
            : "mr:"+evidence.path("repositoryId").asText()+":"+evidence.path("mr").asInt()+":"+evidence.path("sha").asText();
        String target=ModelPolicy.digest(trace.path("turn").asText()+":"+identity);
        for (String stage:List.of("readable","scoped","retrieved","ranked","cited")) {
            if (!coverage.path(stage).isArray()) return Map.of();
            boolean present=false;
            for (var item:coverage.path(stage)) if (item.asText().equals(target)) present=true;
            result.put(stage,present ? "命中" : coverage.path(stage+"Limited").asBoolean() ? "待查" : "未命中");
        }
        return result;
    }

    static String finding(JsonNode trace, Map<String,String> path) {
        for (String stage:path.keySet()) {
            if ("命中".equals(path.get(stage))) continue;
            if ("待查".equals(path.get(stage))) return "待查";
            return switch(stage) {
                case "readable" -> trace.path("coverage").path("strict").asBoolean() ? "范围筛选" : "待查";
                case "scoped" -> "范围筛选";
                case "retrieved" -> "召回";
                case "ranked" -> "排序";
                default -> "待查";
            };
        }
        return "待查";
    }
}
