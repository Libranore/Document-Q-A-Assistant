package local.workspace;

import java.util.List;
import local.workspace.delivery.ConversationOrganization;
import com.fasterxml.jackson.annotation.JsonInclude;
import java.util.UUID;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.core.JsonProcessingException;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.context.event.EventListener;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.CONFLICT;

@Service
public class Conversations {
    record Turn(UUID id, String question, List<JsonNode> events, String status) {}
    private final JdbcClient db;
    private final ObjectMapper json;

    private final PersonalScope scope;
    Conversations(JdbcClient db, ObjectMapper json, PersonalScope scope) { this.db = db; this.json = json; this.scope=scope; }

    @EventListener(ApplicationReadyEvent.class)
    @Transactional
    public void recover() {
        db.sql("update conversation_turn set status='INTERRUPTED' where status='RUNNING'").update();
        db.sql("update conversation set busy=false").update();
    }

    public record Entry(UUID id, String question, @JsonInclude(JsonInclude.Include.NON_NULL) ConversationOrganization organization) {}

    @Transactional
    public void organize(UUID id, ConversationOrganization.Change change) {
        if (!scope.multiUser()) throw new ResponseStatusException(org.springframework.http.HttpStatus.NOT_FOUND);
        lock(id);
        var current = db.sql("select custom_title,favorite,organization_revision from conversation where id=?")
            .param(id).query((rs, i) -> new ConversationOrganization(id.toString(), rs.getString(1),
                rs.getBoolean(2), rs.getInt(3))).single();
        var next = current.apply(change);
        if (next != current)
            db.sql("update conversation set custom_title=?,favorite=?,organization_revision=? where id=?")
                .param(1, next.title()).param(2, next.favorite()).param(3, next.revision()).param(4, id).update();
    }

    public List<Entry> list() {
        return db.sql("""
                select t.conversation_id,t.question%s from conversation_turn t
                join (select c.id,min(s.turn_order) as first_turn,max(s.turn_order) as latest_turn
                      from conversation c join conversation_turn s on s.conversation_id=c.id
                      where c.owner=? group by c.id) a
                  on a.id=t.conversation_id and a.first_turn=t.turn_order
                join conversation c on c.id=t.conversation_id
                order by a.latest_turn desc
                """.formatted(scope.multiUser() ? ",c.custom_title,c.favorite,c.organization_revision" : ""))
                .param(scope.owner()).query((rs, row) -> {
                    UUID id = rs.getObject(1, UUID.class);
                    return new Entry(id, rs.getString(2), scope.multiUser() && rs.getInt(5) > 0
                        ? new ConversationOrganization(id.toString(), rs.getString(3), rs.getBoolean(4), rs.getInt(5)) : null);
                }).list();
    }

    List<Turn> history(UUID conversation) {
        String owner=scope.owner();
        var owners=db.sql("select owner from conversation where id=?").param(conversation).query(String.class).list();
        if(!owners.isEmpty() && !owners.get(0).equals(owner)) throw new ResponseStatusException(org.springframework.http.HttpStatus.NOT_FOUND);
        return db.sql("select id,question,events,status from conversation_turn where conversation_id=? and conversation_id in (select id from conversation where owner=?) order by turn_order")
                .params(conversation,owner).query((rs, row) -> {
                    try {
                        List<JsonNode> events = json.readValue(rs.getString("events"), json.getTypeFactory().constructCollectionType(List.class, JsonNode.class));
                        return new Turn(rs.getObject("id", UUID.class), rs.getString("question"), events, rs.getString("status"));
                    } catch (JsonProcessingException ex) { throw new IllegalStateException(ex); }
                }).list();
    }

    private void lock(UUID id) {
        db.sql("select id from conversation where id=? and owner=? for update")
            .params(id,scope.owner()).query(UUID.class).optional()
            .orElseThrow(() -> new ResponseStatusException(org.springframework.http.HttpStatus.NOT_FOUND));
    }

    @Transactional
    public void delete(UUID id) {
        lock(id);
        db.sql("delete from conversation_turn where conversation_id=?").param(id).update();
        // Legacy clients choose their own IDs. Reserve the UUID without retaining any account or content.
        if (scope.multiUser())
            db.sql("update conversation set custom_title=null,favorite=false,organization_revision=0 where id=?").param(id).update();
        db.sql("update conversation set busy=false,owner=':deleted:' where id=?").param(id).update();
    }

    boolean protectsVersion(UUID manualId, int number) {
        // Only inspect turns mentioning this manual. Versionless events were written against v1.
        if(scope.multiUser() && db.sql("""
            select count(*) from delivery_personal_citation c join manual_version v on c.version_id=v.id
            where v.project_id=? and v.version_number=?
            """).params(manualId,number).query(Integer.class).single()>0) return true;
        String id = manualId.toString();
        return db.sql("select events,status from conversation_turn where position(? in events)>0").param(id)
                .query(rs -> {
                    while (rs.next()) {
                        try {
                            var events = json.readTree(rs.getString("events"));
                            if (usesVersion(events.findValues("citation"), "manualId", id, number)) return true;
                            if ("RUNNING".equals(rs.getString("status"))
                                    && usesVersion(events.findPath("scope"), "id", id, number)) return true;
                        } catch (JsonProcessingException e) { throw new IllegalStateException(e); }
                    }
                    return false;
                });
    }

    private boolean usesVersion(Iterable<JsonNode> entries, String key, String id, int number) {
        for (var entry : entries) {
            if (id.equals(entry.path(key).asText()) && entry.path("version").asInt(1) == number) return true;
        }
        return false;
    }

    @Transactional
    public void begin(UUID conversation, UUID turn, String question, String initialEvents, UUID afterTurn) {
        if(scope.multiUser()) {
            db.sql("insert into conversation(id,owner) values(?,?) on conflict do nothing").params(conversation,scope.owner()).update();
        } else db.sql("merge into conversation(id) key(id) values(?)").param(conversation).update();
        if (db.sql("update conversation set busy=true where id=? and busy=false and owner=?").params(conversation,scope.owner()).update() != 1)
            throw new ResponseStatusException(CONFLICT, "会话中仍有问题正在回答");
        if (afterTurn != null) {
            // A queued follow-up or retry must still follow the exact turn the user saw.
            UUID last = db.sql("select id from conversation_turn where conversation_id=? order by turn_order desc limit 1")
                    .param(conversation).query(UUID.class).optional().orElse(null);
            if (!afterTurn.equals(last)) throw new ResponseStatusException(CONFLICT);
        }
        db.sql("insert into conversation_turn(id,conversation_id,question,events,status) values(?,?,?,?,'RUNNING')")
                .params(turn, conversation, question, initialEvents).update();
    }

    boolean running(UUID turn) {
        return db.sql("select count(*) from conversation_turn where id=? and status='RUNNING'")
                .param(turn).query(Integer.class).single() == 1;
    }

    @Transactional
    public void stop(UUID conversation, UUID turn) {
        lock(conversation);
        String status = db.sql("""
                select status from conversation_turn where id=? and conversation_id=?
                  and exists (select 1 from conversation where id=? and owner=?) for update
                """).params(turn, conversation, conversation, scope.owner()).query(String.class).optional()
                .orElseThrow(() -> new ResponseStatusException(org.springframework.http.HttpStatus.NOT_FOUND));
        if ("STOPPED".equals(status)) return;
        if (!"RUNNING".equals(status)) throw new ResponseStatusException(CONFLICT);
        db.sql("update conversation_turn set status='STOPPED' where id=?").param(turn).update();
        db.sql("update conversation set busy=false where id=?").param(conversation).update();
    }

    @Transactional
    public boolean save(UUID conversation, UUID turn, List<Object> events, String status) throws JsonProcessingException {
        if (db.sql("select id from conversation where id=? and busy=true for update")
                .param(conversation).query(UUID.class).optional().isEmpty()) return false;
        int changed = db.sql("update conversation_turn set events=?,status=? where id=? and status='RUNNING'")
                .params(json.writeValueAsString(events), status, turn).update();
        if (changed != 0 && !status.equals("RUNNING"))
            db.sql("update conversation set busy=false where id=?").param(conversation).update();
        return changed == 1;
    }
}
