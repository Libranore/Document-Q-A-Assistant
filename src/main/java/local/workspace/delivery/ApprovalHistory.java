package local.workspace.delivery;

import com.fasterxml.jackson.databind.JsonNode;
import java.time.Instant;
import java.util.*;
import java.util.regex.Pattern;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import static local.workspace.delivery.GitLabTimeline.*;
import static local.workspace.delivery.RepositorySync.*;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class ApprovalHistory {
    record Reference(String repository,int mr,String sha,String path,String blob,Instant at) {}
    record Document(Reference ref,String text,List<Review> reviews,String fileUrl,String mrUrl) {}
    record Answer(String text,List<Reference> citations) {}
    private final RepositorySync sync;
    ApprovalHistory(RepositorySync sync) { this.sync=sync; }
    private static final Map<String,String> LABELS=Map.of("approved","已获批","rules_met","已获批",
        "unapproved","整体批准已撤回","rules_pending","审批规则尚未满足","approval","个人批准","unapproval","个人撤回");
    static String label(Review review) { return LABELS.get(review.action()); }
    static boolean overall(Review r) {return Set.of("approved","unapproved","rules_pending","rules_met").contains(r.action());}
    List<Document> documents(String id,String account,Instant cutoff,String path) {
        Access access=sync.access(id,account);
        if(access==null) return List.of();
        var stored=sync.history(id,account);
        var candidates=stored.versions().stream().filter(v->!v.at().isAfter(cutoff) && (path==null || v.path().equals(path))).toList();
        var events=new ArrayList<>(stored.reviews());
        events.addAll(sync.hooks(id));
        var result=new ArrayList<Document>();
        var mrAccess=new HashMap<Integer,JsonNode>();
        var ruleAccess=new HashMap<Integer,JsonNode>();
        for(var v:candidates) {
            String mr=GitLab.mr(access.repository(),v.mr());
            if(mrAccess.computeIfAbsent(v.mr(),k->sync.git.optional(access.token(),mr)).isNull()) continue;
            var file=sync.git.optional(access.token(),GitLab.file(access.repository(),v.path(),v.sha()));
            if(!file.path("blob_id").asText().equals(v.blob())) continue;
            var readable=new ArrayList<Review>();
            for(var event:events) {
                if(event.mr()!=v.mr() || !event.sha().equals(v.sha()) || event.at().isAfter(cutoff)) continue;
                if(!event.note().isEmpty()) {
                    var note=sync.git.optional(access.token(),mr+"/notes/"+event.note());
                    if(!note.path("system").asBoolean() || !note.path("author").path("username").asText().equals(event.actor())) continue;
                } else if(ruleAccess.computeIfAbsent(v.mr(),k->sync.git.optional(access.token(),mr+"/approvals")).isNull()) continue;
                readable.add(event);
            }
            readable.sort(Comparator.comparing(Review::at));
            var ref=new Reference(access.repository(),v.mr(),v.sha(),v.path(),v.blob(),v.at());
            String base=sync.git.host+"/"+access.repository()+"/-/"; String encoded=Arrays.stream(v.path().split("/")).map(GitLab::encode).collect(java.util.stream.Collectors.joining("/"));
            result.add(new Document(ref,GitLab.original(file),readable,base+"blob/"+v.sha()+"/"+encoded,base+"merge_requests/"+v.mr()));
        }
        result.sort(Comparator.comparing(d->d.ref.at));
        return result;
    }
    private static int score(String question,String text) {
        var clean=question.toLowerCase(Locale.ROOT);
        var target=text.toLowerCase(Locale.ROOT);
        var terms=new HashSet<String>();
        var matcher=Pattern.compile("[a-z0-9_.-]+|[\\p{IsHan}]{2,}").matcher(clean);
        while(matcher.find()) {
            String term=matcher.group();
            if(term.charAt(0)<128) terms.add(term);
            else for(int i=1;i<term.length();i++) terms.add(term.substring(i-1,i+1));
        }
        return (int)terms.stream().filter(target::contains).count();
    }
    private static String excerpt(String question,Document doc) {
        return doc.text.lines().map(String::strip).filter(s->!s.isBlank() && !s.startsWith("#"))
            .max(Comparator.comparingInt(s->score(question,s))).orElse(doc.ref.path);
    }
    Answer answer(String question,List<Document> documents) {
        if(documents.isEmpty()) return new Answer("目前没有可核实的项目依据。",List.of());
        boolean code=question.matches(".*(最新代码|新增代码|最新改动|最新提交).*");
        var scores=new LinkedHashMap<String,Integer>();
        for(var d:documents) scores.merge(d.ref.path,score(question,d.ref.path+" "+d.text),Math::max);
        int best=Collections.max(scores.values());
        if((best==0 && !code && !question.matches(".*(方案|决定|审批|获批|Spec).*")) || scores.values().stream().filter(s->s==best).count()!=1)
            return new Answer("无法唯一确定所问的文档，请补充文件名或要求中的关键词。",List.of());
        String path=scores.entrySet().stream().filter(e->e.getValue()==best).findFirst().orElseThrow().getKey();
        var docs=documents.stream().filter(d->d.ref.path.equals(path)).toList();
        if(code) {
            var latest=docs.get(docs.size()-1);
            var personal=latest.reviews.stream().filter(r->r.action().equals("approval")).toList();
            String msg=personal.isEmpty()?"尚未找到对这一提交的个人审阅记录。":"该提交有个人批准记录："+personal.get(personal.size()-1).actor()+"。";
            return new Answer("最新可查提交 "+latest.ref.sha+"。"+msg,List.of(latest.ref));
        }
        var versions=new LinkedHashMap<String,List<Document>>();
        for(var d:docs) versions.computeIfAbsent(d.ref.mr+"/"+d.ref.blob,k->new ArrayList<>()).add(d);
        var parts=new ArrayList<String>(); var refs=new LinkedHashSet<Reference>();
        for(var group:versions.values()) {
            var latest=group.get(group.size()-1);
            var events=group.stream().flatMap(d->d.reviews.stream()).sorted(Comparator.comparing(Review::at)).toList();
            var status=events.stream().filter(ApprovalHistory::overall).reduce((a,b)->b);
            String state="待核实，缺少当时的整体审批依据";
            if(status.isPresent()) {
                var r=status.get();
                state=label(r)+(r.rules().isEmpty()?"":"（"+r.rules()+"）");
                for(var d:group) if(d.ref.sha.equals(r.sha())) refs.add(d.ref);
                if (events.stream().anyMatch(e->e.at().isAfter(r.at()) && e.action().equals("unapproval")))
                    state="有后续个人撤回，整体状态待核实";
            } else if(!events.isEmpty()) state=label(events.get(events.size()-1))+"，缺少当时的审批规则，无法确认整体获批";
            parts.add(excerpt(question,latest)+" — "+state);
            if(status.isEmpty() || !latest.ref.sha.equals(status.get().sha())) refs.add(latest.ref);
        }
        return new Answer(String.join("\n",parts),List.copyOf(refs));
    }
}
