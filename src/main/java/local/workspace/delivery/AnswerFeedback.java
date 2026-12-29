package local.workspace.delivery;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.http.HttpServletRequest;
import java.time.Instant;
import java.util.Set;
import java.util.UUID;
import local.workspace.ModelPolicy;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
class AnswerFeedback {
    record Input(String vote, String category, String note, ProjectEvidence.Material evidence) {
        void validate() {
            if (!"up".equals(vote) && !"down".equals(vote)
                    || category != null && !CATEGORIES.contains(category)
                    || note != null && (note.length() > 1000 || note.indexOf(0) >= 0))
                throw new ResponseStatusException(BAD_REQUEST);
        }
    }
    record Receipt(String id, String turn) {}
    private record Trace(String recorded, String digest, JsonNode data) {}
    private static final Set<String> CATEGORIES = Set.of(
        "理解偏差", "遗漏", "过时", "错误引用", "推断错误", "过简", "过繁", "其他");

    private final DeliveryDatabase data;
    private final RepositorySync sync;
    private final ProjectEvidence evidence;

    AnswerFeedback(DeliveryDatabase data, RepositorySync sync, ProjectEvidence evidence) {
        this.evidence = evidence;
        this.data = data;
        this.sync = sync;
    }

    @PostMapping("/api/projects/{project}/conversations/{turn}/feedback")
    Receipt project(@PathVariable String project, @PathVariable String turn,
                    @RequestBody Input input, HttpServletRequest request) {
        String account = Accounts.current(request);
        input.validate();
        return data.tx.execute(tx -> {
            if (data.db.queryForList("""
                select c.id from delivery_chat c join delivery_member m on c.project=m.project and c.account=m.account
                where c.id=? and c.project=? and c.account=? and m.accepted for update
                """, String.class, turn, project, account).isEmpty())
                throw new ResponseStatusException(NOT_FOUND);
            if (input.evidence != null) {
                var scope = new ProjectEvidence.Scope(null, null, null, null, null, null, null,
                    "strict", null, java.util.List.of(input.evidence));
                if (scope.pages().isEmpty()) {
                    data.db.queryForList("""
                        select generation from delivery_connection where project=? and account=? for update
                        """, String.class, project, account);
                } else if (data.db.queryForList("""
                    select v.number from delivery_document_version v join delivery_document d on v.document=d.id
                    where d.project=? and d.id=? and v.number=? and not v.withdrawn for update
                    """, Integer.class, project, input.evidence.document().toString(), input.evidence.version()).isEmpty())
                    throw new ResponseStatusException(NOT_FOUND);
                evidence.questionSources(project, account, Instant.now(), scope);
            }
            return save(account, project, turn, turn, input);
        });
    }

    @PostMapping("/api/conversations/{conversation}/turns/{turn}/feedback")
    Receipt personal(@PathVariable UUID conversation, @PathVariable UUID turn,
                     @RequestBody Input input, HttpServletRequest request) {
        String account = Accounts.current(request);
        input.validate();
        return data.tx.execute(tx -> {
            if (data.db.queryForList("""
                select t.id from conversation_turn t join conversation c on c.id=t.conversation_id
                where t.id=? and c.id=? and c.owner=? and t.status='COMPLETE' for update
                """, UUID.class, turn, conversation, account).isEmpty())
                throw new ResponseStatusException(NOT_FOUND);
            var item = input.evidence;
            if (item != null) {
                if (item.document() == null || item.version() == null || item.version() < 1
                        || item.repositoryId() != null || item.mr() != null || item.sha() != null)
                    throw new ResponseStatusException(BAD_REQUEST);
                if (data.db.queryForList("""
                    select v.id from project_manual p join manual_version v on v.project_id=p.id
                    where p.id=? and p.owner=? and v.version_number=? and v.status='READY' and not v.archived for update
                    """, UUID.class, item.document(), account, item.version()).isEmpty())
                    throw new ResponseStatusException(NOT_FOUND);
            }
            return save(account, null, conversation.toString(), turn.toString(), input);
        });
    }

    private Receipt save(String account, String project, String conversation, String turn, Input input) {
        String owner = ModelPolicy.digest(account);
        // Only the server can select the final trace. A paused attempt may share this turn id.
        var trace = data.db.query("""
            select recorded,payload from model_trace where turn_id=? and owner_digest=?
            """, (row, i) -> {
                String payload = row.getString(2);
                return new Trace(row.getString(1), ModelPolicy.digest(payload),
                    sync.decode(payload, new TypeReference<JsonNode>() {}));
            }, turn, owner).stream().filter(t -> {
                var value = t.data;
                return turn.equals(value.path("turn").asText())
                    && conversation.equals(value.path("conversation").asText())
                    && (project == null ? Set.of("manual") : Set.of("project", "release")).contains(value.path("scene").asText())
                    && Set.of("complete", "budget").contains(value.path("outcome").asText());
            }).max(java.util.Comparator.comparing(t -> Instant.parse(t.recorded)))
              .orElseThrow(() -> new ResponseStatusException(CONFLICT));

        var receipt = new Receipt(UUID.randomUUID().toString(), turn);
        data.db.update("""
            insert into answer_feedback(id,owner_digest,project,conversation_id,turn_id,trace_recorded,
                trace_digest,vote,category,explanation,evidence,submitted) values(?,?,?,?,?,?,?,?,?,?,?,?)
            """, receipt.id, owner, project, conversation, turn, trace.recorded, trace.digest,
            input.vote, input.category, input.note, input.evidence == null ? null : sync.encode(input.evidence), Instant.now().toString());
        return receipt;
    }
}
