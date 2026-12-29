package local.workspace.delivery;

import java.util.*;
import java.util.regex.Pattern;
import local.workspace.ManualMarkdown;
import static local.workspace.delivery.ApprovalHistory.*;
import static local.workspace.delivery.EvidenceSearch.environment;

/** Offsets always address the immutable original, never a token stream or a vector row. */
final class SemanticChunks {
    static final String STRATEGY="line-v1";
    static final int CHILD=384, PARENT=960, MAX_CHILDREN=512;
    private static final Pattern ROOT=Pattern.compile(
        "(?i)^(?:[-*] +\\[[ x]\\]|(?:GET|PUT|POST|PATCH|DELETE)\\s+/|接口[：: ]|需求(?:点|编号)?[：: 0-9]|测试用例|用例[：: 0-9]|(?:case|test|req)[-_ :0-9]).*");

    record Chunk(int start,int end,int parent,String heading) {
        String text(String body) {return body.substring(start,end);}
        boolean allowed(Document doc,String env) {
            String local=environment(heading+" "+text(doc.text()));
            return doc.context().accepts(start) && (env.isBlank() || env.equals(local));
        }
    }

    static List<Chunk> split(String body,int size) {
        var result=new ArrayList<Chunk>();
        int parent=0, last=0;
        String heading="";
        for(var line:ManualMarkdown.evidenceLines(body)) {
            // Headers, blank lines and independent API/requirement/test roots end a parent.
            String gap=body.substring(last,line.start()).replace("\r\n","\n");
            if(!line.heading().equals(heading) || gap.chars().filter(c->c=='\n').count()>1 ||
                !gap.isBlank() || ROOT.matcher(line.text()).matches()) parent=result.size();
            heading=line.heading();
            for(int start=line.start();start<line.end();) {
                if(result.size()==MAX_CHILDREN) return List.of(); // Never activate an incomplete version.
                int end=Math.min(start+size,line.end());
                if(end<line.end() && Character.isHighSurrogate(body.charAt(end-1))) end--;
                if(parent<result.size() && end-result.get(parent).start>PARENT) parent=result.size();
                result.add(new Chunk(start,end,parent,heading));
                start=end;
            }
            last=line.end();
        }
        return result;
    }

    static Document expand(Document doc,List<Chunk> chunks,int index,String env) {
        var child=chunks.get(index);
        int first=index, last=index;
        while(first>child.parent && chunks.get(first-1).allowed(doc,env)) first--;
        while(last+1<chunks.size() && chunks.get(last+1).parent==child.parent &&
              chunks.get(last+1).allowed(doc,env)) last++;
        return ProjectEvidence.slice(doc,doc.ref().range(chunks.get(first).start,chunks.get(last).end));
    }
}
