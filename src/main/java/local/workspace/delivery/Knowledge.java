package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import java.time.Instant;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
@RequestMapping("/api/projects/{id}/conversations/{key}/knowledge")
class Knowledge {
    record Draft(String citation,String source,int version,String filename,String excerpt,
                 String question,String conclusion,String scope,String author,Instant at,int readers,String revision) {}
    record Publish(String citation,String question,String conclusion,String scope,String revision,boolean confirmed) {}
    private final DeliveryDatabase data;
    private final ProjectQuestions questions;
    private final InquiryRuns runs;
    private final ProjectLibrary library;

    Knowledge(DeliveryDatabase data,ProjectQuestions questions,InquiryRuns runs,ProjectLibrary library) {
        this.data=data;
        this.questions=questions;
        this.runs=runs;
        this.library=library;
    }

    @GetMapping
    Draft draft(@PathVariable String id,@PathVariable String key,@RequestParam String citation,HttpServletRequest request) {
        return prepare(id,key,citation,Accounts.current(request));
    }

    private Draft prepare(String id,String key,String citation,String account) {
        var doc=questions.sharedExcerpt(id,account,key,citation);
        var ref=doc.ref();
        // Project documents are readable to all accepted members, including future ones.
        // Bind the review to current memberships without enumerating names to non-owners.
        var readers=data.db.query("""
            select m.account,coalesce(v.revision,'initial') from delivery_member m
            left join delivery_membership_revision v on v.project=m.project and v.account=m.account
            where m.project=? and m.accepted order by m.account
            """,(r,i)->r.getString(1)+":"+r.getString(2),id);
        String revision=EvidenceSearch.digest(id+":"+key+":"+citation+":"+String.join(",",readers));
        String excerpt=doc.text().strip();
        if(excerpt.isEmpty()) throw new ResponseStatusException(CONFLICT);
        excerpt=excerpt.substring(0,excerpt.offsetByCodePoints(0,Math.min(2000,excerpt.codePointCount(0,excerpt.length()))));
        return new Draft(citation,ref.blob(),ref.sourceNumber(),ref.path(),excerpt,
            "《"+ref.path()+"》确认了什么？",excerpt,"仅适用于本项目所列版本",account,Instant.now(),readers.size(),revision);
    }

    private static String reviewed(Draft draft,String field,String suggestion) {
        if(field==null || field.isBlank()) throw new ResponseStatusException(BAD_REQUEST);
        String value=field.strip();
        // Allow redaction by shortening an excerpt, never arbitrary pasted content.
        if(!value.equals(suggestion) && !draft.excerpt.contains(value))
            throw new ResponseStatusException(BAD_REQUEST);
        return value;
    }

    @PostMapping
    ProjectLibrary.Entry publish(@PathVariable String id,@PathVariable String key,@RequestBody Publish input,
                                 HttpServletRequest request) {
        if(!input.confirmed || input.citation==null) throw new ResponseStatusException(BAD_REQUEST);
        String account=Accounts.current(request);
        return data.tx.execute(tx->{
            runs.guardParent(id,account,key);
            // Serialize acceptance of pending invitations with the final audience check.
            data.db.queryForList("select account from delivery_member where project=? order by account for update",
                String.class,id);
            var draft=prepare(id,key,input.citation,account);
            if(!draft.revision.equals(input.revision)) throw new ResponseStatusException(CONFLICT);
            String question=reviewed(draft,input.question,draft.question);
            String conclusion=reviewed(draft,input.conclusion,draft.conclusion);
            String scope=reviewed(draft,input.scope,draft.scope);
            String body="""
                # 团队知识

                ## 问题
                %s

                ## 核实结论
                %s

                ## 适用范围
                %s

                ## 版本依据
                %s · V%d · %s

                确认人 %s
                """.formatted(question,conclusion,scope,draft.filename,draft.version,draft.source,account);
            String fingerprint=EvidenceSearch.digest(key+":"+draft.citation+":"+body);
            return library.publishKnowledge(id,draft.source,draft.version,fingerprint,body+"确认时间 "+draft.at);
        });
    }
}
