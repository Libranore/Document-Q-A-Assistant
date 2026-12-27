package local.workspace;

import java.util.List;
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
class Conversations {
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

    record Entry(UUID id, String question) {}

    List<Entry> list() {
        return db.sql("""
                select t.conversation_id,t.question from conversation_turn t
                join (select c.id,min(s.turn_order) as first_turn,max(s.turn_order) as latest_turn
                      from conversation c join conversation_turn s on s.conversation_id=c.id
                      where c.owner=? group by c.id) a
                  on a.id=t.conversation_id and a.first_turn=t.turn_order
                order by a.latest_turn desc
                """).param(scope.owner()).query((rs, row) ->
                new Entry(rs.getObject(1, UUID.class), rs.getString(2))).list();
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
    public UUID begin(UUID conversation, String question, String initialEvents) {
        if(scope.multiUser()) {
            db.sql("insert into conversation(id,owner) values(?,?) on conflict do nothing").params(conversation,scope.owner()).update();
        } else db.sql("merge into conversation(id) key(id) values(?)").param(conversation).update();
        if (db.sql("update conversation set busy=true where id=? and busy=false and owner=?").params(conversation,scope.owner()).update() != 1)
            throw new ResponseStatusException(CONFLICT, "会话中仍有问题正在回答");
        UUID turn = UUID.randomUUID();
        db.sql("insert into conversation_turn(id,conversation_id,question,events,status) values(?,?,?,?,'RUNNING')")
                .params(turn, conversation, question, initialEvents).update();
        return turn;
    }

    @Transactional
    public void save(UUID conversation, UUID turn, List<Object> events, String status) throws JsonProcessingException {
        int changed = db.sql("update conversation_turn set events=?,status=? where id=? and status='RUNNING'")
                .params(json.writeValueAsString(events), status, turn).update();
        if (changed != 0 && !status.equals("RUNNING"))
            db.sql("update conversation set busy=false where id=?").param(conversation).update();
    }
}
