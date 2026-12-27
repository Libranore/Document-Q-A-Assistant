package local.workspace.delivery;

import java.util.*;
import java.util.regex.Pattern;
import local.workspace.ManualMarkdown;
import static local.workspace.delivery.ApprovalHistory.*;
import static local.workspace.delivery.EvidenceSearch.*;

/** Keep the same identifier boundaries for indexed candidates and local verification. */
final class KeywordTerms {
    private static final int MAX_TERMS=32768;

    // Analyze Chinese as overlapping bigrams and identifiers as whole, case-sensitive terms.
    static Set<String> tokens(String text) {
        var values=QuickLookup.identifiers(text);
        var phrases=Pattern.compile("[\\p{IsHan}]{2,}").matcher(text);
        while(phrases.find() && values.size()<=MAX_TERMS) {
            for(int n=phrases.start();n+1<phrases.end() && values.size()<=MAX_TERMS;n++) values.add(text.substring(n,n+2));
        }
        if(values.size()>MAX_TERMS) return Set.of();
        var hashed=new HashSet<String>();
        for(var value:values) hashed.add(digest(value));
        return hashed;
    }

    static List<Hit> locate(String question,DecisionInquiry.Plan plan,List<Document> docs,ProjectEvidence.Scope scope,
                            java.util.function.Supplier<List<Hit>> baseline) {
        if(QuickLookup.analysis(question)) return baseline.get();
        String id=QuickLookup.target(question);
        String phrase=question.strip().replaceFirst("[？?。]+$","");
        if(id==null && !phrase.matches("[\\p{IsHan}]{2,40}")) return baseline.get();
        var exact=new ArrayList<Hit>();
        String env=plan.scope().isBlank()?environment(question):plan.scope();
        for(var doc:docs) {
            for(var line:ManualMarkdown.evidenceLines(doc.text())) {
                if(!doc.context().accepts(line.start())) continue;
                var text=line.heading()+" "+line.text();
                if(id==null?!text.contains(phrase):!QuickLookup.identifiers(line.text()).contains(id)) continue;
                var local=environment(line.text());
                if(local.isEmpty()) local=environment(line.heading()+" "+doc.ref().path());
                if(!env.isBlank() && !env.equals(local)) continue;
                int base=Objects.requireNonNullElse(doc.ref().start(),0);
                var ref=doc.ref().range(base+line.start(),base+line.end());
                var passage=new Document(ref,line.text(),doc.reviews(),doc.fileUrl(),doc.mrUrl(),
                    doc.context().passage(line.start()),line.heading());
                exact.add(new Hit(passage,1,List.of()));
                break;
            }
        }
        if(id==null && exact.isEmpty()) return baseline.get();
        if("prefer".equals(scope.mode())) exact.sort(Comparator.comparing(h->!scope.selected(h.document().ref())));
        return exact;
    }
}
