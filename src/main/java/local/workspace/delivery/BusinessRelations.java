package local.workspace.delivery;

import java.util.*;
import java.util.regex.Pattern;
import local.workspace.ManualMarkdown;
import static local.workspace.delivery.ApprovalHistory.*;
import static local.workspace.delivery.EvidenceSearch.*;

/** Traverse only explicit edges on originals already opened in this request. */
final class BusinessRelations {
    private static final Pattern LABEL=Pattern.compile("^(?:关联)?业务[：:]\\s*([^，。；\\n]{2,48})$");
    private static final Pattern OBJECT=Pattern.compile("(?<![\\w])([#!])([1-9][0-9]{0,8})(?![0-9])");

    static List<Hit> locate(String question,DecisionInquiry.Plan plan,List<Document> docs,ProjectEvidence.Scope scope) {
        if(QuickLookup.quick(question)) return List.of();
        var issues=new HashSet<Integer>();
        var merges=new HashSet<Integer>();
        if(scope.issue()!=null) issues.add(scope.issue());
        if(scope.mr()!=null) merges.add(scope.mr());
        var matcher=OBJECT.matcher(question);
        while(matcher.find()) (matcher.group(1).equals("#")?issues:merges).add(Integer.valueOf(matcher.group(2)));
        String env=plan.scope().isBlank()?environment(question):plan.scope();
        var terms=words(normalize(question));
        var hits=new ArrayList<Hit>();
        for(var doc:docs) {
            QuestionTools.checkDeadline();
            var ref=doc.ref();
            if(ref.start()!=null) continue;
            boolean linked=ref.kind()==SourceKind.MERGE_REQUEST && merges.contains(ref.mr())
                || ref.kind()==SourceKind.ISSUE && issues.contains(ref.sourceNumber())
                || !Collections.disjoint(doc.context().issues(),issues);
            Hit best=null;
            for(var line:ManualMarkdown.evidenceLines(doc.text())) {
                if(!doc.context().accepts(line.start())) continue;
                var label=LABEL.matcher(line.heading());
                boolean tagged=label.matches() && label.group(1).strip().length()>=2 && question.contains(label.group(1).strip());
                boolean module=doc.context().at(line.start()).stream().anyMatch(s->!s.isBlank() &&
                    (s.equals(scope.business()) || question.contains(s)));
                if(!linked && !tagged && !module) continue;
                String local=environment(line.text());
                if(local.isEmpty()) local=environment(line.heading()+" "+ref.path());
                if(!env.isBlank() && !env.equals(local)) continue;
                // An unrelated line in the right module must not become a positive answer.
                long overlap=terms.stream().filter(normalize(line.text())::contains).count();
                if(!tagged && overlap==0 && !question.matches(".*(关联|相关|清单|哪些|列出|[#!][0-9]+).*")) continue;
                double score=(linked?2:1)+overlap;
                if(best==null || score>best.score()) {
                    var passage=new Document(ref.range(line.start(),line.end()),line.text(),doc.reviews(),
                        doc.fileUrl(),doc.mrUrl(),doc.context().passage(line.start()),line.heading());
                    best=new Hit(passage,score,List.of());
                }
            }
            if(best!=null) hits.add(best);
        }
        hits.sort(Comparator.comparingDouble(Hit::score).reversed());
        return hits;
    }
}
