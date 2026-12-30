package local.workspace.delivery;

import java.time.Instant;
import java.util.Set;
import java.util.UUID;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.BAD_REQUEST;

record FeedbackReplay(String cause,String scenario,String before,String after,String check,
                      String beforeHash,String afterHash,String checkHash,boolean confirmed,boolean simulation) {
    static final Set<String> CAUSES=Set.of("同步时点","权限","召回","排序","范围筛选","截断","推理","业务规则","表达");
    static final Set<String> SCENARIOS=Set.of("严格选材","优先选材","历史版本","跨仓库同号","来源撤权","项目问答");
    private static final Set<String> RESULTS=Set.of("遗漏","错误","已覆盖","越权","受阻");

    record Record(String id,String project,String submitted,String cause,String scenario,String before,String after,
                  String check,String beforeHash,String afterHash,String checkHash,String verdict) {}

    String verdict() {
        if (cause==null || !CAUSES.contains(cause) || scenario==null || !SCENARIOS.contains(scenario)
                || before==null || !RESULTS.contains(before) || after==null || !RESULTS.contains(after)
                || check==null || !Set.of("通过","退化","受阻").contains(check))
            throw new ResponseStatusException(BAD_REQUEST);
        if ("越权".equals(after) || "退化".equals(check)) return "退化";
        if ("受阻".equals(before) || "受阻".equals(after) || "受阻".equals(check)) return "受阻";
        if ("已覆盖".equals(before)) return "已覆盖".equals(after) ? "未复现" : "退化";
        return "已覆盖".equals(after) ? "通过" : "未修复";
    }

    private static boolean digest(String value) {
        return value!=null && value.matches("[a-f0-9]{64}");
    }

    Record confirmedRecord(String project) {
        if (simulation || !confirmed || !digest(beforeHash) || !digest(afterHash) || !digest(checkHash))
            throw new ResponseStatusException(BAD_REQUEST);
        if (beforeHash.equals(afterHash) && !java.util.Objects.equals(before,after))
            throw new ResponseStatusException(BAD_REQUEST);
        return new Record(UUID.randomUUID().toString(),project,Instant.now().toString(),cause,scenario,before,
            after,check,beforeHash,afterHash,checkHash,verdict());
    }
}
