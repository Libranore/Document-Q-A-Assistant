package local.workspace.delivery;

import java.nio.charset.StandardCharsets;
import java.security.*;
import java.util.*;
import java.util.regex.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import static local.workspace.delivery.ApprovalHistory.*;

/** Rank only passages whose original version was opened with the requesting member's access. */
@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class EvidenceSearch {
    static final String CONFIG="hybrid-v1/char-bigram+alias-hash256/cosine";
    private static final List<List<String>> ALIASES=List.of(
        List.of("支付","付款","扣款","收银","payment","checkout"),List.of("重试","重发","再试","retry","补试"),
        List.of("库存","存货","stock","inventory"),List.of("释放","解锁","归还","release stock"),
        List.of("订单","order"),List.of("发布","发版","release"),List.of("回调","通知回调","callback","webhook"),
        List.of("正式环境","生产环境","线上环境","production","prod"),List.of("沙箱","测试环境","sandbox"));
    private static final Pattern WORD=Pattern.compile("[a-z0-9]+|[\\p{IsHan}]+");
    private static final Pattern LINE=Pattern.compile("[^\\r\\n]+");
    private final DeliveryDatabase data;
    EvidenceSearch(DeliveryDatabase data) {this.data=data;}
    record Hit(Document document,double score,List<Document> conditions) {}
    static String environment(String text) {
        String normalized=normalize(text);
        if(normalized.contains("正式环境")) return "正式环境";
        if(normalized.contains("沙箱")) return "沙箱";
        return "";
    }
    static String normalize(String text) {
        String value=text.toLowerCase(Locale.ROOT);
        for(var group:ALIASES) for(String alias:group) value=value.replace(alias,group.get(0));
        return value;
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
    List<Hit> rank(String question,DecisionInquiry.Plan plan,List<Document> docs) {
        return rank(question,plan,docs,false);
    }
    void rebuild(List<Document> documents) {
        rank("",new DecisionInquiry.Plan("","","decision"),documents,true);
    }
    private List<Hit> rank(String question,DecisionInquiry.Plan plan,List<Document> docs,boolean rebuild) {
        String query=question+" "+plan.topic();
        String scope=plan.scope().isBlank()?environment(question):plan.scope();
        var terms=words(query);
        int[] queryVector=vector(query);
        var hits=new ArrayList<Hit>();
        for(var doc:docs) {
            var lines=LINE.matcher(doc.text());
            var headings=new TreeMap<Integer,String>();
            Hit best=null;
            var conditions=new HashMap<String,List<Document>>();
            String bestHeading="";
            while(lines.find()) {
                String line=lines.group().strip();
                if(line.isBlank()) continue;
                if(line.startsWith("#")) {
                    int level=0;while(level<line.length() && line.charAt(level)=='#') level++;
                    headings.tailMap(level).clear();headings.put(level,line);continue;
                }
                String heading=String.join(" ",headings.values());
                if(!doc.context().accepts(lines.start())) continue;
                String env=environment(line);
                if(env.isEmpty()) env=environment(heading+" "+doc.ref().path());
                if(!scope.isEmpty() && !scope.equals(env)) continue;
                String content=doc.ref().path()+" "+heading+" "+line;
                double overlap=terms.stream().filter(content.toLowerCase(Locale.ROOT)::contains).count();
                double score=overlap+4*cosine(content,queryVector,rebuild);
                int start=lines.start()+lines.group().indexOf(line);
                int base=doc.ref().start()==null?0:doc.ref().start();
                var ref=doc.ref().range(base+start,base+start+line.length());
                var passage=new Document(ref,line,doc.reviews(),doc.fileUrl(),doc.mrUrl(),doc.context().passage(start));
                if(line.matches(".*(生效|开始适用|发布后适用|上线后适用).*"))
                    conditions.computeIfAbsent(heading,k->new ArrayList<>()).add(passage);
                var hit=new Hit(passage,score,List.of());
                if(best==null || score>best.score) {best=hit;bestHeading=heading;}
            }
            if(best!=null && (best.score>=0.9 || plan.intent().equals("code") || question.matches(".*(能否开始|能开始|可以开始|安排|何时生效|何时适用|批准了吗).*"))) hits.add(new Hit(best.document,best.score,conditions.getOrDefault(bestHeading,List.of())));
        }
        hits.sort(Comparator.comparingDouble(Hit::score).reversed().thenComparing(h->h.document.ref().path())
            .thenComparing(h->h.document.ref().at()));
        return hits;
    }
}
