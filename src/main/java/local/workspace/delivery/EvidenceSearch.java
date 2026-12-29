package local.workspace.delivery;

import java.nio.charset.StandardCharsets;
import java.security.*;
import java.util.*;
import java.util.regex.*;
import local.workspace.ManualMarkdown;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import static local.workspace.delivery.ApprovalHistory.*;

/** Rank only passages whose original version was opened with the requesting member's access. */
@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class EvidenceSearch {
    static final String CONFIG="hybrid-v2/char-bigram+alias-hash256/cosine";
    private static final List<List<String>> ALIASES=List.of(
        List.of("支付","付款","扣款","收银","payment","checkout"),List.of("重试","重发","再试","retry","补试"),
        List.of("库存","存货","stock","inventory"),List.of("释放","解锁","归还","release stock"),
        List.of("订单","order"),List.of("发布","发版","release"),List.of("回调","通知回调","callback","webhook"),
        List.of("正式环境","生产环境","线上环境","production","prod"),List.of("沙箱","测试环境","sandbox"));
    private static final Pattern WORD=Pattern.compile("[a-z0-9]+|[\\p{IsHan}]+");

    private final DeliveryDatabase data;
    EvidenceSearch(DeliveryDatabase data) {this.data=data;}
    record Hit(Document document,double score,List<Document> conditions) {}
    static String environment(String text) {
        String normalized=normalize(text);
        if(normalized.contains("正式环境")) return "正式环境";
        if(normalized.contains("沙箱")) return "沙箱";
        return "";
    }
    static boolean acceptsEnvironment(String target,String heading,String text) {
        String requested=normalize(target.strip());
        String source=normalize(heading+" "+text);
        return (!source.contains("正式环境") || requested.equals("正式环境")) &&
            (!source.contains("沙箱") || requested.equals("沙箱"));
    }
    static String normalize(String text) {
        String value=text.toLowerCase(Locale.ROOT);
        for(var group:ALIASES) for(String alias:group) value=value.replace(alias,group.get(0));
        return value;
    }
    static boolean coversRequirement(String question,Document passage) {
        String requested=normalize(question),quoted=normalize(passage.heading()+" "+passage.text());
        // Retrieval may use fuzzy overlap. An approval needs every substantive clause and quantity.
        var quantities=Pattern.compile("(?<![0-9])([0-9]+)\\s*(次|分钟|小时|天|秒|%)").matcher(requested);
        while(quantities.find()) {
            String value=quantities.group(1)+"\\s*"+quantities.group(2);
            if(!Pattern.compile("(?<![0-9])"+value).matcher(quoted).find()) return false;
        }
        String subject=requested.replaceAll("\\d{4}[-年]\\d{1,2}[-月]\\d{1,2}日?"," ")
            .replaceAll("正式环境|沙箱|线上实际|实际部署|线上行为|现在|团队|当前|能否开始开发|能开始开发|可以开始开发|开发安排|何时生效|何时适用"," ")
            .replaceAll("为什么|为何|采纳理由|原因|批准了吗|获批了吗|是否获批|是否批准|最多|几次|多少次|定了|次数|请问|能否|可以|是否|是多少|多少|怎么|如何|已经|了吗|[时后能会的并及和与吗了呢]"," ");
        // Recognise separate concepts even when a question leaves out words between them.
        for(var aliases:ALIASES) {
            String concept=aliases.get(0);
            if(subject.contains(concept) && !quoted.contains(concept)) return false;
            subject=subject.replace(concept," ");
        }
        for(String term:words(subject)) {
            if(term.length()>1 && !quoted.contains(term)) return false;
        }
        return true;
    }
    private static Set<String> words(String text) {
        var tokens=new HashSet<String>();
        var matcher=WORD.matcher(text.toLowerCase(Locale.ROOT));
        while(matcher.find()) {
            String term=matcher.group();
            if(term.charAt(0)<128 || term.length()<2) tokens.add(term);
            else for(int i=1;i<term.length();i++) tokens.add(term.substring(i-1,i+1));
        }
        return tokens;
    }
    static String digest(String value) {
        try {return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8)));}
        catch(NoSuchAlgorithmException e){throw new IllegalStateException(e);}
    }
    private static int[] vector(String text) {
        int[] result=new int[256];
        String normalized=normalize(text);
        for(String term:words(normalized)) result[Math.floorMod(term.hashCode(),result.length)]++;
        for(var aliases:ALIASES) if(normalized.contains(aliases.get(0))) result[ALIASES.indexOf(aliases)]+=4;
        return result;
    }
    private double cosine(String content,int[] query,boolean rebuild) {
        String key=digest(CONFIG+content);
        String cast=data.postgres?"cast(? as vector)":"?";
        var embeddings=data.db.queryForList("select cast(embedding as varchar) from delivery_embedding where digest=?",String.class,key);
        String encoded;
        if(rebuild && !embeddings.isEmpty()) {
            encoded=Arrays.toString(vector(content)).replace(" ","");
            data.db.update("update delivery_embedding set embedding="+cast+" where digest=?",encoded,key);
        } else if(embeddings.isEmpty()) {
            encoded=Arrays.toString(vector(content)).replace(" ","");
            data.db.update("insert into delivery_embedding values(?,"+cast+") on conflict do nothing",key,encoded);
        } else encoded=embeddings.get(0);
        if(data.postgres && !rebuild) return data.db.queryForObject("select 1-(embedding <=> cast(? as vector)) from delivery_embedding where digest=?",
            Double.class,Arrays.toString(query),key);
        String[] values=encoded.substring(1,encoded.length()-1).split(",");
        double dot=0,length=0,qLength=0;
        for(int i=0;i<query.length;i++) {
            int n=Integer.parseInt(values[i]);dot+=n*query[i];length+=n*n;qLength+=query[i]*query[i];
        }
        return dot/Math.sqrt(Math.max(1,length*qLength));
    }
    List<Hit> rank(String question,DecisionInquiry.Plan plan,List<Document> docs,ProjectEvidence.Scope scope) {
        // Keep path lookup on the local ranker; repeated codes need all definitions.
        String primary=QuickLookup.target(question);
        if(primary!=null && !primary.startsWith("/"))
            return KeywordTerms.locate(question,plan,docs,scope,List::of);
        boolean contextual=scope.path()!=null || scope.issue()!=null || scope.mr()!=null || (scope.branch()!=null && !scope.branch().isBlank())
            || (scope.business()!=null && !scope.business().isBlank());
        var ranked=rank(question,plan,docs,false,contextual);
        if(!"prefer".equals(scope.mode())) return ranked;
        return ranked.stream().sorted(Comparator.comparing(hit->!scope.selected(hit.document().ref()))).toList();
    }
    void rebuild(List<Document> documents) {
        rank("",new DecisionInquiry.Plan("","","decision"),documents,true,false);
    }
    private List<Hit> rank(String question,DecisionInquiry.Plan plan,List<Document> docs,boolean rebuild,boolean contextual) {
        String query=question+" "+plan.topic();
        String scope=plan.scope().isBlank()?environment(question):plan.scope();
        String subject=normalize(question).replaceAll("正式环境|沙箱|现在|团队|当前|定了|定为|能否开始开发|能开始开发|可以开始开发|开发安排|何时生效|何时适用|批准了吗|获批了吗|写了什么|是否获批|实际|几次|多少次|最多|[？? ]","");
        var subjectTerms=words(subject);
        var terms=words(normalize(query));
        int[] queryVector=vector(query);
        var hits=new ArrayList<Hit>();
        var targets=QuickLookup.targets(question);
        for(var doc:docs) {
            Hit best=null;
            var conditions=new HashMap<String,List<Document>>();
            String bestHeading="";
            for(var segment:ManualMarkdown.evidenceLines(doc.text())) {
                String line=segment.text(),heading=segment.heading();
                if(!doc.context().accepts(segment.start())) continue;
                String env=environment(line);
                if(env.isEmpty()) env=environment(heading+" "+doc.ref().path());
                if(!scope.isEmpty() && !scope.equals(env)) continue;
                if(!targets.isEmpty() && !QuickLookup.identifiers(line).containsAll(targets)) continue;
                if(targets.isEmpty() && !QuickLookup.covers(question,heading+" "+line)) continue;
                String content=doc.ref().path()+" "+heading+" "+line;
                String normalized=normalize(content);
                double overlap=terms.stream().filter(normalized::contains).count();
                double score=overlap+4*cosine(content,queryVector,rebuild);
                int start=segment.start();
                int base=doc.ref().start()==null?0:doc.ref().start();
                var ref=doc.ref().range(base+start,base+start+line.length());
                var passage=new Document(ref,line,doc.reviews(),doc.fileUrl(),doc.mrUrl(),doc.context().passage(start),heading);
                if(line.matches(".*(生效|开始适用|发布后适用|上线后适用).*"))
                    conditions.computeIfAbsent(heading,k->new ArrayList<>()).add(passage);
                boolean genericScope=subjectTerms.isEmpty() && (contextual ||
                    question.matches(".*(?:几次|多少次).*") && line.matches(".*[0-9]+\\s*次.*"));
                boolean relevant=subjectTerms.stream().anyMatch(normalized::contains);
                if(targets.isEmpty() && !genericScope && !relevant && !plan.intent().equals("code")) continue;
                var hit=new Hit(passage,score,List.of());
                if(best==null || score>best.score) {best=hit;bestHeading=heading;}
            }
            if(best!=null) hits.add(new Hit(best.document,best.score,conditions.getOrDefault(bestHeading,List.of())));
        }
        hits.sort(Comparator.comparingDouble(Hit::score).reversed().thenComparing(h->h.document.ref().path())
            .thenComparing(h->h.document.ref().at()));
        return hits;
    }
}
