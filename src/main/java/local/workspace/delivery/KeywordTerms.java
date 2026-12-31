package local.workspace.delivery;

import java.util.*;
import java.util.regex.Pattern;
import local.workspace.ManualMarkdown;
import static local.workspace.delivery.ApprovalHistory.*;
import static local.workspace.delivery.EvidenceSearch.*;

/** Keep the same identifier boundaries for indexed candidates and local verification. */
final class KeywordTerms {


    // Analyze Chinese as overlapping bigrams and identifiers as whole, case-sensitive terms.
    static Set<String> tokens(String text) {
        var values=QuickLookup.identifiers(text);
        addBigrams(text,values);
        if(values.size()>QuickLookup.MAX_TERMS) return Set.of();
        var hashed=new HashSet<String>();
        for(var value:values) hashed.add(digest(value));
        return hashed;
    }

    private static void addBigrams(String text,Set<String> values) {
        var phrases=Pattern.compile("[\\p{IsHan}]{2,}").matcher(text);
        while(phrases.find() && values.size()<=QuickLookup.MAX_TERMS) {
            for(int n=phrases.start();n+1<phrases.end() && values.size()<=QuickLookup.MAX_TERMS;n++) values.add(text.substring(n,n+2));
        }
    }

    static List<Hit> locate(String question,DecisionInquiry.Plan plan,List<Document> docs,ProjectEvidence.Scope scope,
                            java.util.function.Supplier<List<Hit>> baseline) {
        if(QuickLookup.analysis(question)) return baseline.get();
        var targets=QuickLookup.targets(question);
        var context=new HashSet<String>();
        // Generic question wording can also occur in a heading or definition. It must
        // not outweigh a business qualifier or break a tie for an unqualified code.
        if(!targets.isEmpty()) addBigrams(question.replaceAll(
            "错误码|参数|字段|状态码|配置项|请问|处理方法|解决方法|解决办法|什么意思|是什么|含义|表示|(?:如何|怎么)(?:处理|解决|理解|使用|办)?"," "),context);
        String phrase=question.strip().replaceFirst("[？?。]+$","");
        if(targets.isEmpty() && !phrase.matches("[\\p{IsHan}]{2,40}")) return baseline.get();
        var exact=new ArrayList<Hit>();
        String env=plan.scope().isBlank()?environment(question):plan.scope();
        for(var doc:docs) {
            for(var line:ManualMarkdown.evidenceLines(doc.text())) {
                if(!doc.context().accepts(line.start())) continue;
                var text=line.heading()+" "+line.text();
                if(targets.isEmpty()?!text.contains(phrase):!QuickLookup.identifiers(line.text()).containsAll(targets)) continue;
                var local=environment(line.text());
                if(local.isEmpty()) local=environment(line.heading()+" "+doc.ref().path());
                if(!env.isBlank() && !env.equals(local)) continue;
                int base=Objects.requireNonNullElse(doc.ref().start(),0);
                var ref=doc.ref().range(base+line.start(),base+line.end());
                var passage=new Document(ref,line.text(),doc.reviews(),doc.fileUrl(),doc.mrUrl(),
                    doc.context().passage(line.start()),line.heading());
                // A section heading provides stronger scope than incidental words in the body.
                double overlap=context.stream().filter(text::contains).count()
                    + (context.size()+1L)*context.stream().filter(line.heading()::contains).count();
                exact.add(new Hit(passage,1+overlap,List.of()));
                if(targets.isEmpty()) break;
            }
        }
        if(targets.isEmpty() && exact.isEmpty()) return baseline.get();
        // Leave ties intact: the question may not identify a unique definition.
        if(!targets.isEmpty()) {
            double best=exact.stream().mapToDouble(Hit::score).max().orElse(0);
            exact.removeIf(hit->hit.score()<best);
        }
        if("prefer".equals(scope.mode())) exact.sort(Comparator.comparing(h->!scope.selected(h.document().ref())));
        return exact;
    }
}
