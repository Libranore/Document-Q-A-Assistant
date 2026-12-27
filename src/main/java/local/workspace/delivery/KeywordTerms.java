package local.workspace.delivery;

import java.util.*;
import java.util.regex.Pattern;
import local.workspace.ManualMarkdown;
import static local.workspace.delivery.ApprovalHistory.*;
import static local.workspace.delivery.EvidenceSearch.*;

/** Keep the same identifier boundaries for indexed candidates and local verification. */
final class KeywordTerms {
    private static final Pattern URL=Pattern.compile("https?://[A-Za-z0-9_.:-]+",Pattern.CASE_INSENSITIVE);
    private static final Pattern IDENTIFIER=Pattern.compile(
        "(?<![a-zA-Z0-9_./-])(?:/[a-zA-Z0-9_{}:-]+(?:/[a-zA-Z0-9_{}:-]+)*(?:\\.[a-zA-Z0-9_-]+)*"
        +"|[a-zA-Z0-9_]+(?:[.-][a-zA-Z0-9_]+)*)(?![a-zA-Z0-9_/-])");
    private static final Pattern FIELD=Pattern.compile("(?:错误码|参数|字段|状态码|配置项)\\s*[：:是为]?\\s*[\u0060“‘]?([A-Za-z0-9_][A-Za-z0-9_.-]*)");
    private static final Pattern QUALIFIED=Pattern.compile(
        "[A-Za-z][A-Za-z0-9]*[_-][A-Za-z0-9_-]+|[A-Za-z]+[A-Z][a-z][A-Za-z0-9]*|[A-Z]{1,10}[0-9]{2,}|[A-Za-z]+(?:\\.[A-Za-z0-9_-]+){2,}");
    private static final int MAX_TERMS=32768;

    private static Set<String> identifiers(String content) {
        var ids=new LinkedHashSet<String>();
        var matches=IDENTIFIER.matcher(URL.matcher(content).replaceAll(" "));
        while(matches.find() && ids.size()<=MAX_TERMS)
            if(matches.end()-matches.start()<=500) ids.add(matches.group());
        return ids;
    }

    private static String target(String question) {
        var ids=identifiers(question);
        for(String term:ids) if(term.startsWith("/")) return term;
        var field=FIELD.matcher(question);
        if(field.find()) return field.group(1);
        return ids.stream().filter(id->QUALIFIED.matcher(id).matches()).findFirst().orElse(null);
    }

    // Analyze Chinese as overlapping bigrams and identifiers as whole, case-sensitive terms.
    static Set<String> tokens(String text) {
        var values=identifiers(text);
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
                            List<Hit> baseline) {
        if(question.matches("(?s).*(批准|获批|审批|是否上线|部署状态|采纳|为什么|对比|差异|审阅).*")) return baseline;
        String id=target(question);
        String phrase=question.strip().replaceFirst("[？?。]+$","");
        if(id==null && !phrase.matches("[\\p{IsHan}]{2,40}")) return baseline;
        var exact=new ArrayList<Hit>();
        String env=plan.scope().isBlank()?environment(question):plan.scope();
        for(var doc:docs) {
            for(var line:ManualMarkdown.evidenceLines(doc.text())) {
                if(!doc.context().accepts(line.start())) continue;
                var text=line.heading()+" "+line.text();
                if(id==null?!text.contains(phrase):!identifiers(text).contains(id)) continue;
                var local=environment(line.text());
                if(local.isEmpty()) local=environment(line.heading()+" "+doc.ref().path());
                if(!env.isBlank() && !env.equals(local)) continue;
                var ref=doc.ref().range(line.start(),line.end());
                var passage=new Document(ref,line.text(),doc.reviews(),doc.fileUrl(),doc.mrUrl(),
                    doc.context().passage(line.start()),line.heading());
                exact.add(new Hit(passage,1,List.of()));
                break;
            }
        }
        if(id==null && exact.isEmpty()) return baseline;
        if("prefer".equals(scope.mode())) exact.sort(Comparator.comparing(h->!scope.selected(h.document().ref())));
        return exact;
    }
}
