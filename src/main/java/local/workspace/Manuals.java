package local.workspace;

import java.util.Arrays;
import java.util.List;
import java.util.UUID;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

import static org.springframework.http.HttpStatus.*;

@Service
public class Manuals {
    public enum Status { RECEIVED, PROCESSING, READY, EMPTY, FAILED }
    public record Manual(UUID id, String filename, Status status) {}
    public record Passage(int position, String text) {}

    private final JdbcClient db;

    Manuals(JdbcClient db) {
        this.db = db;
    }

    public Manual receive(String filename, String source) {
        Manual manual = new Manual(UUID.randomUUID(), filename, Status.RECEIVED);
        db.sql("insert into manual(id,filename,source_text,status) values(?,?,?,?)")
                .params(manual.id(), filename, source, manual.status().name()).update();
        return manual;
    }

    public List<Manual> list() {
        return db.sql("select id,filename,status from manual order by received_at desc, id")
                .query(Manual.class).list();
    }

    public Manual get(UUID id) {
        return db.sql("select id,filename,status from manual where id=?").param(id)
                .query(Manual.class).optional().orElseThrow(() -> new ResponseStatusException(NOT_FOUND));
    }

    public void requireReady(UUID id) {
        if (get(id).status() != Status.READY) {
            throw new ResponseStatusException(CONFLICT, "手册尚未就绪");
        }
    }

    public List<Passage> passages(UUID id) {
        requireReady(id);
        return db.sql("select position, body as text from passage where manual_id=? order by position")
                .param(id).query(Passage.class).list();
    }

    public List<Passage> context(UUID id, int position) {
        requireReady(id);
        var context = db.sql("""
                select position, body as text from passage where manual_id=?
                and position between ? and ? order by position
                """).params(id, (long) position - 1, (long) position + 1).query(Passage.class).list();
        if (context.stream().noneMatch(p -> p.position() == position)) throw new ResponseStatusException(NOT_FOUND);
        return context;
    }

    public List<String> search(UUID id, String query) {
        requireReady(id);
        if (query.isBlank()) {
            throw new ResponseStatusException(BAD_REQUEST, "请输入检索词");
        }
        return db.sql("""
                select body from passage
                where manual_id=? and locate(lower(?), lower(body)) > 0 order by position
                """).params(id, query.strip()).query(String.class).list();
    }

    public List<UUID> processing() {
        return db.sql("select id from manual where status='PROCESSING'").query(UUID.class).list();
    }

    public void beginReceived() {
        db.sql("update manual set status='PROCESSING' where status='RECEIVED'").update();
    }

    public void markProcessingFailed(UUID id) {
        db.sql("update manual set status='FAILED' where id=? and status='PROCESSING'").param(id).update();
    }

    @Transactional
    public Manual retry(UUID id) {
        db.sql("update manual set status='RECEIVED' where id=? and status='FAILED'").param(id).update();
        Manual manual = get(id);
        if (manual.status() == Status.EMPTY) {
            throw new ResponseStatusException(CONFLICT, "正文为空，请更换文件重新上传");
        }
        return manual;
    }

    @Transactional
    public void index(UUID id) {
        String source = db.sql("select source_text from manual where id=?").param(id).query(String.class).single();
        String content = source.startsWith("\uFEFF") ? source.substring(1) : source;
        if (!ManualMarkdown.hasBody(ManualMarkdown.PARSER.parse(content))) {
            db.sql("update manual set status='EMPTY' where id=?").param(id).update();
            return;
        }
        List<String> passages = Arrays.stream(content.split("\\R\\s*\\R"))
                .map(String::strip)
                .filter(text -> text.codePoints().anyMatch(c -> !Character.isWhitespace(c) && !Character.isSpaceChar(c)))
                .toList();
        for (int i = 0; i < passages.size(); i++) {
            db.sql("insert into passage(manual_id,position,body) values(?,?,?)")
                    .params(id, i, passages.get(i)).update();
        }
        db.sql("update manual set status=? where id=?")
                .params((passages.isEmpty() ? Status.EMPTY : Status.READY).name(), id).update();
    }
}
