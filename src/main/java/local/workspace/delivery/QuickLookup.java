package local.workspace.delivery;

import java.util.*;
import java.util.regex.Pattern;

import static local.workspace.delivery.ApprovalHistory.*;

final class QuickLookup {
    private static final Pattern URL=Pattern.compile("https?://[A-Za-z0-9_.:-]+",Pattern.CASE_INSENSITIVE);
    private static final Pattern IDENTIFIER=Pattern.compile(
        "(?<![a-zA-Z0-9_./-])(?:/[a-zA-Z0-9_{}:-]+(?:/[a-zA-Z0-9_{}:-]+)*(?:\\.[a-zA-Z0-9_-]+)*"
        +"|[a-zA-Z0-9_]+(?:[.-][a-zA-Z0-9_]+)*)(?![a-zA-Z0-9_/-])");
    private static final String LABEL="(?:错误码|参数|字段|状态码|配置项)";
    private static final String VALUE="[A-Za-z0-9_]+(?:[.-][A-Za-z0-9_]+)*";
    private static final String SEPARATOR="\\s*[：:是为]?\\s*[\u0060“‘\"']?";
    // Prefer the explicit name on the right in "HTTP 参数 connectTimeout".
    // The left boundary prevents the last component of /api/pay from becoming a field.
    private static final Pattern FIELD=Pattern.compile(LABEL+SEPARATOR+"("+VALUE+")"
        +"|(?<![A-Za-z0-9_./-])("+VALUE+")[\u0060”’\"']?\\s*"+LABEL+"(?!"+SEPARATOR+VALUE+")");
    private static final Pattern QUALIFIED=Pattern.compile(
        "[A-Za-z][A-Za-z0-9]*[_-][A-Za-z0-9_-]+|[A-Za-z]+[A-Z][a-z][A-Za-z0-9]*|[A-Z]{1,10}[0-9]{2,}|[A-Za-z]+(?:\\.[A-Za-z0-9_-]+){2,}");
    static final int MAX_TERMS=32768;

    static Set<String> identifiers(String content) {
        var ids=new LinkedHashSet<String>();
        var matches=IDENTIFIER.matcher(URL.matcher(content).replaceAll(" "));
        while(matches.find() && ids.size()<=MAX_TERMS)
            if(matches.end()-matches.start()<=500) ids.add(matches.group());
        return ids;
    }

    static String target(String question) {
        return targets(question).stream().findFirst().orElse(null);
    }

    // A path identifies the endpoint, not every field on it. Match named fields
    // in that same passage before selecting a document's best hit.
    static Set<String> targets(String question) {
        if(analysis(question)) return Set.of();
        var ids=identifiers(question);
        var required=new LinkedHashSet<String>();
        ids.stream().filter(id->id.startsWith("/")).findFirst().ifPresent(required::add);
        var fields=FIELD.matcher(question);
        while(fields.find()) required.add(fields.group(1)!=null?fields.group(1):fields.group(2));
        if(required.isEmpty()) ids.stream().filter(id->QUALIFIED.matcher(id).matches()).findFirst().ifPresent(required::add);
        return required;
    }

    private static final Pattern NAME = Pattern.compile("参数名|参数叫|超时参数|接口路径|错误码|字段名|配置项");
    private static final Pattern ANALYSIS = Pattern.compile("批准|获批|审批|是否上线|部署状态|采纳|为什么|对比|差异|审阅");

    static boolean quick(String question) {
        return target(question) != null || NAME.matcher(question).find() && !ANALYSIS.matcher(question).find();
    }

    static boolean analysis(String question) {
        return ANALYSIS.matcher(question).find();
    }

    // Strip only absolute API paths. Bare team/repository still carries an access requirement.
    static String withoutPaths(String question) {
        return URL.matcher(question).replaceAll(" ").replaceAll("(?<![A-Za-z0-9_./-])/[A-Za-z0-9_{}:./-]+", " ");
    }

    private static final Pattern SUBJECT = Pattern.compile("([\\p{IsHan}]{2,12})接口");
    static boolean covers(String question, String content) {
        if (!NAME.matcher(question).find() || analysis(question)) return true;
        var subject = SUBJECT.matcher(question);
        if (subject.find()) {
            String term = subject.group(1).replaceFirst("^(?:请问|查询|请查|查一下|查)", "");
            if (!content.contains(term)) return false;
        }
        return !question.contains("超时") || content.contains("超时") || content.toLowerCase(Locale.ROOT).contains("timeout");
    }

    static Answer quote(List<EvidenceSearch.Hit> hits) {
        if (hits.isEmpty()) return new Answer("在当前可读范围内无法核实这个标识，请核对拼写和版本。", List.of());
        var passage = hits.get(0).document();
        var different = hits.stream().map(EvidenceSearch.Hit::document)
            .filter(doc -> !doc.text().equals(passage.text())).findFirst();
        if (different.isPresent()) {
            var other = different.get();
            return new Answer("同一标识有不同说明，可能存在冲突，请核对适用范围。\n原文摘录：" + passage.text()
                + "\n原文摘录：" + other.text(), List.of(passage.ref(), other.ref()));
        }
        return new Answer("原文摘录：" + passage.text(), List.of(passage.ref()));
    }
}
