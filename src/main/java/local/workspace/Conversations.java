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

    Conversations(JdbcClient db, ObjectMapper json) { this.db = db; this.json = json; }

    @EventListener(ApplicationReadyEvent.class)
    @Transactional
    public void recover() {
        db.sql("update conversation_turn set status='INTERRUPTED' where status='RUNNING'").update();
        db.sql("update conversation set busy=false").update();
    }

    List<Turn> history(UUID conversation) {
        return db.sql("select id,question,events,status from conversation_turn where conversation_id=? order by turn_order")
                .param(conversation).query((rs, row) -> {
                    try {
                        List<JsonNode> events = json.readValue(rs.getString("events"), json.getTypeFactory().constructCollectionType(List.class, JsonNode.class));
                        return new Turn(rs.getObject("id", UUID.class), rs.getString("question"), events, rs.getString("status"));
                    } catch (JsonProcessingException ex) { throw new IllegalStateException(ex); }
                }).list();
    }

    @Transactional
    public UUID begin(UUID conversation, String question) {
        db.sql("merge into conversation(id) key(id) values(?)").param(conversation).update();
        if (db.sql("update conversation set busy=true where id=? and busy=false").param(conversation).update() != 1)
            throw new ResponseStatusException(CONFLICT, "会话中仍有问题正在回答");
        UUID turn = UUID.randomUUID();
        db.sql("insert into conversation_turn(id,conversation_id,question,events,status) values(?,?,?,'[]','RUNNING')")
                .params(turn, conversation, question).update();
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
