package local.workspace.delivery;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;

import java.util.List;
import java.util.UUID;
import java.util.function.Function;
import static org.springframework.http.HttpStatus.*;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class ReplayStore {
    static final String PROJECT = "/api/projects/payment-replay";
    static final String TOPIC = "支付失败重试次数";
    record Source(String id, String topic, String scope, String version, String kind, String title,
                  String location, String text, String reviewer, Integer required) {
        Citation cite(Snapshot snapshot) {
            return new Citation(id, kind, title, PROJECT + "/evidence/" + id + "?snapshot=" + snapshot);
        }
    }
    record Citation(String id, String kind, String title, String href) {}
    enum Snapshot {
        approved, proposal, partial, discussion;
        boolean includes(Source source) {
            if (!source.scope.equals("正式环境")) return true;
            return switch (this) {
                case proposal -> !source.kind.equals("approval");
                case partial -> !source.id.equals("prod-approval-2");
                case discussion -> !source.kind.equals("adoption");
                default -> true;
            };
        }
    }
    record Step(String kind, List<String> evidence, long millis) {}
    record Run(String id, int budget, int used, String stop, List<Step> steps) {}
    record Turn(String question, String answer, String topic, String scope, Snapshot snapshot,
                List<Citation> citations, Run run) {}
    record Conversation(String id, List<Turn> turns) {}

    private final JdbcTemplate db;
    private final TransactionTemplate tx;
    private final ObjectMapper json;

    ReplayStore(@Value("${delivery.jdbc-url}") String url, @Value("${delivery.db-user:}") String username,
                @Value("${delivery.db-password:}") String password, ObjectMapper json) {
        var data = new DriverManagerDataSource(url, username, password);
        this.json = json;
        db = new JdbcTemplate(data);
        tx = new TransactionTemplate(new DataSourceTransactionManager(data));
        tx.executeWithoutResult(status -> {
            if (url.startsWith("jdbc:postgresql:")) db.execute("select pg_advisory_xact_lock(763488021)");
            loadSql(data, "schema.sql");
            if (db.queryForObject("select count(*) from replay_installation", Integer.class) == 0)
                loadSql(data, "payment-replay.sql");
        });
    }

    private void loadSql(DriverManagerDataSource data, String file) {
        var script = new ResourceDatabasePopulator(new ClassPathResource("delivery/" + file));
        script.setSqlScriptEncoding("UTF-8");
        script.execute(data);
    }

    private static final String VISIBLE = """
        select e.* from replay_evidence e join replay_grant g on g.scope=e.scope where g.member_id=?
        """;
    private List<Source> sources(Snapshot snapshot, String sql, Object... params) {
        return db.query(VISIBLE + sql, (r, i) -> new Source(r.getString("id"), r.getString("topic"),
            r.getString("scope"), r.getString("version"), r.getString("kind"), r.getString("title"),
            r.getString("location"), r.getString("body"), r.getString("reviewer"),
            (Integer) r.getObject("required_count")), params).stream().filter(snapshot::includes).toList();
    }
    List<Source> find(String member, Snapshot snapshot, String topic, String scope, String kind, String version) {
        return sources(snapshot, " and e.topic=? and e.scope=? and e.kind=? and (?='' or e.version=?) order by e.id",
            member, topic, scope, kind, version, version);
    }
    Source source(String member, Snapshot snapshot, String id) {
        return sources(snapshot, " and e.id=?", member, id).stream().findFirst()
            .orElseThrow(() -> new ResponseStatusException(NOT_FOUND));
    }

    Conversation append(String member, String id, Function<List<Turn>,Turn> next) {
        return tx.execute(status -> {
            String key = id == null ? UUID.randomUUID().toString() : id;
            if (id == null) db.update("insert into replay_conversation values (?,?)", key, member);
            authorizeConversation(member, key, true);
            var history = history(member, key);
            var turn = next.apply(history);
            db.update("insert into replay_turn values (?,?,?)", key, history.size()+1, encode(turn));
            return new Conversation(key, history(member, key));
        });
    }
    Conversation conversation(String member, String id) {
        authorizeConversation(member, id, false);
        return new Conversation(id, history(member, id));
    }
    private void authorizeConversation(String member, String id, boolean lock) {
        if (db.queryForList("select id from replay_conversation where owner=? and id=?" + (lock ? " for update" : ""),
                String.class, member, id).isEmpty()) throw new ResponseStatusException(NOT_FOUND);
    }
    private List<Turn> history(String member, String id) {
        return db.queryForList("select payload from replay_turn where conversation_id=? order by position", String.class, id)
            .stream().map(this::decode).map(turn -> visible(member, turn)).toList();
    }
    private Turn visible(String member, Turn turn) {
        var evidence = turn.run.steps.stream().flatMap(step -> step.evidence.stream()).distinct().toList();
        for (String id : evidence) {
            if (sources(turn.snapshot, " and e.id=?", member, id).isEmpty())
                return new Turn(turn.question, "这部分资料目前无权查看。", "", "", turn.snapshot, List.of(),
                    new Run(turn.run.id, turn.run.budget, turn.run.used, "restricted", List.of()));
        }
        return turn;
    }
    private String encode(Turn turn) {
        try { return json.writeValueAsString(turn); }
        catch (JsonProcessingException e) { throw new IllegalStateException(e); }
    }
    private Turn decode(String value) {
        try { return json.readValue(value, Turn.class); }
        catch (JsonProcessingException e) { throw new IllegalStateException(e); }
    }
}
