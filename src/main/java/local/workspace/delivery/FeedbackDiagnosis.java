package local.workspace.delivery;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.dao.DuplicateKeyException;
import local.workspace.ModelPolicy;
import local.workspace.ModelTrace;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
@RequestMapping("/api/workbench/diagnostics/feedback")
class FeedbackDiagnosis {
    private final DeliveryDatabase data;
    private final ModelTrace traces;
    private final PrivateProjects projects;
    private final RepositorySync sync;

    private final String reviewKey;

    FeedbackDiagnosis(DeliveryDatabase data, ModelTrace traces, PrivateProjects projects, RepositorySync sync,
                      @Value("${manual.feedback.review-key:}") String reviewKey) {
        this.reviewKey=reviewKey;
        this.data=data;
        this.traces=traces;
        this.projects=projects;
        this.sync=sync;
    }

    record Summary(String id,String vote,String category,String submitted) {}
    record Detail(String id,String project,String turn,String category,String vote,String submitted,
                  String scene,String outcome,boolean partial,JsonNode versions,JsonNode stages,JsonNode references,
                  String finding,Map<String,String> path,boolean supplied,boolean explained,List<FeedbackReplay.Record> records) {}

    private String authorize(String project,HttpServletRequest request,HttpServletResponse response) {
        traces.requireDiagnostics(Objects.toString(request.getHeader("X-Diagnostic-Key"),""),response);
        String account=Accounts.current(request);
        if (project!=null) projects.require(project,account);
        return account;
    }

    // An operator may inspect only their own personal space or a project they belong to.
    private static final String VISIBLE="""
        ((f.project=? and exists(select 1 from delivery_member m
            where m.project=f.project and m.account=? and m.accepted))
        or (f.project is null and ?=true and f.owner_digest=?))
        """;

    @GetMapping
    List<Summary> list(@RequestParam(required=false) String project,
                       HttpServletRequest request,HttpServletResponse response) {
        String account=authorize(project,request,response);
        return data.db.query("""
            select f.id,f.vote,f.category,f.submitted from answer_feedback f where
            """+VISIBLE+" order by f.submitted desc,f.id limit 100",
            (row,i)->new Summary(row.getString(1),row.getString(2),row.getString(3),row.getString(4)),
            project,account,project==null,ModelPolicy.digest(account));
    }

    @GetMapping("/{id}")
    Detail read(@PathVariable String id,@RequestParam(required=false) String project,
                HttpServletRequest request,HttpServletResponse response) {
        return load(project,id,authorize(project,request,response));
    }

    @PostMapping("/{id}/preview")
    Map<String,Object> preview(@PathVariable String id,@RequestParam(required=false) String project,
                               @RequestBody FeedbackReplay input,HttpServletRequest request,HttpServletResponse response) {
        load(project,id,authorize(project,request,response));
        return Map.of("simulation",true,"verdict",input.verdict());
    }

    @PostMapping("/{id}/regressions")
    FeedbackReplay.Record record(@PathVariable String id,@RequestParam String project,
                                 @RequestBody FeedbackReplay input,HttpServletRequest request,HttpServletResponse response) {
        String account=authorize(project,request,response);
        String supplied=Objects.toString(request.getHeader("X-Feedback-Review-Key"),"");
        if (reviewKey.length()<32 || reviewKey.equals(request.getHeader("X-Diagnostic-Key"))
                || !MessageDigest.isEqual(reviewKey.getBytes(StandardCharsets.UTF_8),supplied.getBytes(StandardCharsets.UTF_8)))
            throw new ResponseStatusException(FORBIDDEN);
        var item=input.confirmedRecord(project);
        try {
            return data.tx.execute(tx->{
                if (data.db.queryForList("""
                    select account from delivery_member where project=? and account=? and accepted for update
                    """,String.class,project,account).isEmpty()) throw new ResponseStatusException(NOT_FOUND);
                load(project,id,account);
                data.db.update("""
                    insert into feedback_regression(id,feedback,project,reviewer_digest,submitted,cause,scenario,
                        before_result,after_result,guard_result,before_hash,after_hash,check_hash,verdict)
                    values(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                    """,item.id(),id,project,ModelPolicy.digest(account),item.submitted(),item.cause(),item.scenario(),
                    item.before(),item.after(),item.check(),item.beforeHash(),item.afterHash(),item.checkHash(),item.verdict());
                return item;
            });
        } catch (DuplicateKeyException duplicate) {
            throw new ResponseStatusException(CONFLICT);
        }
    }

    private JsonNode decode(String raw) {
        return sync.decode(raw,new TypeReference<JsonNode>(){});
    }

    private Detail load(String project,String id,String account) {
        // A resumed turn may have multiple attempts. Match the one bound to the receipt.
        var records=data.db.query("""
            select id,project,submitted,cause,scenario,before_result,after_result,guard_result,
                   before_hash,after_hash,check_hash,verdict from feedback_regression
            where feedback=? and project=? order by submitted desc,id
            """,(r,i)->new FeedbackReplay.Record(r.getString(1),r.getString(2),r.getString(3),r.getString(4),
                r.getString(5),r.getString(6),r.getString(7),r.getString(8),r.getString(9),r.getString(10),
                r.getString(11),r.getString(12)),id,project);
        var matches=data.db.query("""
            select f.turn_id,f.conversation_id,f.category,f.vote,f.submitted,f.evidence,
                   f.explanation is not null,f.trace_digest,t.payload
            from answer_feedback f join model_trace t on t.turn_id=f.turn_id
              and t.owner_digest=f.owner_digest and t.recorded=f.trace_recorded
            where f.id=? and
            """+VISIBLE,(row,i)->{
                String payload=row.getString(9);
                if (!ModelPolicy.digest(payload).equals(row.getString(8))) return null;
                var trace=decode(payload);
                String turn=row.getString(1);
                if (!turn.equals(trace.path("turn").asText())
                    || !row.getString(2).equals(trace.path("conversation").asText())) return null;
                var evidence=row.getString(6)==null ? null : decode(row.getString(6));
                var path=FeedbackCoverage.path(trace,evidence);
                return new Detail(id,project,turn,row.getString(3),row.getString(4),row.getString(5),
                    trace.path("scene").asText(),trace.path("outcome").asText(),trace.path("partial").asBoolean(),
                    trace.path("versions"),trace.path("stages"),trace.path("references"),
                    FeedbackCoverage.finding(trace,path),path,evidence!=null,row.getBoolean(7),records);
            },id,project,account,project==null,ModelPolicy.digest(account));
        return matches.stream().filter(Objects::nonNull).findFirst()
            .orElseThrow(()->new ResponseStatusException(NOT_FOUND));
    }
}
