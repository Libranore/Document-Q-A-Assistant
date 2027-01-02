package local.workspace;

import java.util.ArrayList;
import java.util.LinkedHashMap;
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
    public record Version(UUID id, int number, String filename, Status status, boolean archived) {}
    public record Manual(UUID id, String filename, Status status, Version latestAvailableVersion, List<Version> versions) {
        public List<Integer> getManageableVersions() {
            return versions.stream().skip(1)
                    .filter(v -> !v.equals(latestAvailableVersion) && v.status() != Status.PROCESSING && v.status() != Status.RECEIVED)
                    .map(Version::number).toList();
        }
    }
    public record Passage(int position, String text) {}
    public record Source(String text, int passageStart, int passageEnd) {}
    private record ProjectManualKey(UUID id, String filename) {}
    private static final String HISTORY = """
            select p.id, p.filename, v.id as version_id, v.version_number, v.filename as upload_name, v.status, v.archived
            from project_manual p join manual_version v on p.id = v.project_id
            """;
    private static final String HISTORY_ORDER = " order by p.received_at desc, p.id, v.version_number desc";

    private final JdbcClient db;
    private final Conversations conversations;
    private final PersonalScope scope;

    Manuals(JdbcClient db, Conversations conversations, PersonalScope scope) {
        this.conversations = conversations;
        this.scope = scope;
        this.db = db;
    }

    @Transactional
    public Manual receive(String filename, String source) {
        var id = UUID.randomUUID();
        db.sql("insert into project_manual(id, filename,owner) values(?,?,?)").params(id, filename,scope.owner()).update();
        insertVersion(id, 1, filename, source);
        return get(id);
    }

    @Transactional
    public Manual append(UUID id, String filename, String source) {
        // Serialize uploads to this manual, including the allocation of their version numbers.
        lockProject(id);
        int number = db.sql("select max(version_number) + 1 from manual_version where project_id=?")
                .param(id).query(Integer.class).single();
        insertVersion(id, number, filename, source);
        return get(id);
    }

    private void lockProject(UUID id) {
        db.sql("select id from project_manual where id=? and owner=? for update").params(id,scope.owner()).query(UUID.class)
                .optional().orElseThrow(() -> new ResponseStatusException(NOT_FOUND));
    }

    private void insertVersion(UUID manualId, int number, String filename, String source) {
        db.sql("""
                insert into manual_version(id,project_id,version_number,filename,source_text,status)
                values(?,?,?,?,?,'RECEIVED')
                """).params(UUID.randomUUID(), manualId, number, filename, source).update();
    }

    public List<Manual> list() {
        return histories(db.sql(HISTORY + " where p.owner=?" + HISTORY_ORDER).param(scope.owner()));
    }

    // Hold the project locks until the turn's scope event is committed. Cleanup uses the same lock.
    public List<Manual> questionScope(List<UUID> requested) {
        var lock = requested == null ? db.sql("select id from project_manual where owner=:owner order by id for update").param("owner",scope.owner())
                : db.sql("select id from project_manual where owner=:owner and id in (:ids) order by id for update").param("owner",scope.owner()).param("ids", requested);
        var ids = lock.query(UUID.class).list();
        if (requested != null && !ids.containsAll(requested)) throw new ResponseStatusException(NOT_FOUND);
        if (ids.isEmpty()) return List.of();
        var scope = histories(db.sql(HISTORY + " where p.id in (:ids)" + HISTORY_ORDER).param("ids", ids));
        if (requested == null) return scope.stream().filter(m -> m.latestAvailableVersion() != null).toList();
        var byId = new LinkedHashMap<UUID, Manual>();
        scope.forEach(manual -> byId.put(manual.id(), manual));
        return requested.stream().distinct().map(byId::get).toList();
    }

    public Manual get(UUID id) {
        return histories(db.sql(HISTORY + " where p.id=? and p.owner=?" + HISTORY_ORDER).params(id,scope.owner())).stream()
                .findFirst().orElseThrow(() -> new ResponseStatusException(NOT_FOUND));
    }

    private List<Manual> histories(JdbcClient.StatementSpec statement) {
        var versionsByManual = new LinkedHashMap<ProjectManualKey, List<Version>>();
        statement.query(rs -> {
            var manual = new ProjectManualKey(rs.getObject("id", UUID.class), rs.getString("filename"));
            var version = new Version(rs.getObject("version_id", UUID.class), rs.getInt("version_number"),
                    rs.getString("upload_name"), Status.valueOf(rs.getString("status")), rs.getBoolean("archived"));
            versionsByManual.computeIfAbsent(manual, key -> new ArrayList<>()).add(version);
        });
        return versionsByManual.entrySet().stream().map(entry -> {
            var versions = entry.getValue();
            var ready = versions.stream().filter(v -> v.status() == Status.READY).findFirst().orElse(null);
            return new Manual(entry.getKey().id(), entry.getKey().filename(),
                    ready == null ? versions.get(0).status() : Status.READY, ready, versions);
        }).toList();
    }

    @Transactional
    public Manual tidyVersion(UUID id, int number, boolean archive) {
        lockProject(id);
        var manual = get(id);
        var version = manual.versions().stream().filter(v -> v.number() == number).findFirst()
                .orElseThrow(() -> new ResponseStatusException(NOT_FOUND));
        if (!manual.getManageableVersions().contains(number))
            throw new ResponseStatusException(CONFLICT, "只能整理历史版本");
        if (archive) {
            if (version.status() != Status.READY) throw new ResponseStatusException(CONFLICT, "只能归档可提问的历史版本");
            db.sql("update manual_version set archived=true where id=?").param(version.id()).update();
        } else {
            if (conversations.protectsVersion(id, number)) throw new ResponseStatusException(CONFLICT, "回答使用了该版本");
            db.sql("delete from passage where version_id=?").param(version.id()).update();
            db.sql("delete from manual_version where id=?").param(version.id()).update();
        }
        return get(id);
    }

    public List<Passage> passages(UUID versionId) {
        return db.sql("select position, body as text from passage where version_id=? order by position")
                .param(versionId).query(Passage.class).list();
    }

    private Version readyVersion(UUID id, int number) {
        var version = version(id, number);
        if (version.status() != Status.READY) throw new ResponseStatusException(CONFLICT, "手册尚未就绪");
        return version;
    }

    public List<Passage> context(UUID id, int position) {
        var first = readyVersion(id, 1);
        var context = db.sql("""
                select position, body as text from passage where version_id=?
                and position between ? and ? order by position
                """).params(first.id(), (long) position - 1, (long) position + 1).query(Passage.class).list();
        if (context.stream().noneMatch(p -> p.position() == position)) throw new ResponseStatusException(NOT_FOUND);
        return context;
    }

    public record PassageRange(int start, int end) {}
    public record VersionText(String text, List<PassageRange> passages, List<ManualMarkdown.Section> sections) {}

    public VersionText versionText(UUID id, int number) {
        String text = sourceText(readyVersion(id, number).id());
        return new VersionText(text, ManualMarkdown.indexedPassages(text)
                .map(p -> new PassageRange(p.start(), p.end())).toList(), ManualMarkdown.sections(text));
    }

    public Source source(UUID id, int number, int position) {
        if (position < 0) throw new ResponseStatusException(NOT_FOUND);
        String text = sourceText(readyVersion(id, number).id());
        var passage = ManualMarkdown.indexedPassages(text).skip(position).findFirst()
                .orElseThrow(() -> new ResponseStatusException(NOT_FOUND));
        return new Source(text, passage.start(), passage.end());
    }

    private String sourceText(UUID versionId) {
        return db.sql("select source_text from manual_version where id=?").param(versionId).query(String.class).single();
    }

    private Version version(UUID id, int number) {
        return db.sql("""
                select id, version_number as number, filename, status, archived from manual_version
                where project_id=? and version_number=? and project_id in (select id from project_manual where owner=?)
                """).params(id, number,scope.owner()).query(Version.class).optional()
                .orElseThrow(() -> new ResponseStatusException(NOT_FOUND));
    }

    public List<String> search(UUID id, Integer version, String query) {
        var ready = version == null ? get(id).latestAvailableVersion() : readyVersion(id, version);
        if (ready == null) throw new ResponseStatusException(CONFLICT, "手册尚未就绪");
        if (query.isBlank()) {
            throw new ResponseStatusException(BAD_REQUEST, "请输入检索词");
        }
        return db.sql("""
                select body from passage
                where version_id=? and position(lower(?) in lower(body)) > 0 order by position
                """).params(ready.id(), query.strip()).query(String.class).list();
    }

    public List<UUID> processing() {
        return db.sql("select id from manual_version where status='PROCESSING'").query(UUID.class).list();
    }

    public void beginReceived() {
        db.sql("update manual_version set status='PROCESSING' where status='RECEIVED'").update();
    }

    public void markProcessingFailed(UUID id) {
        db.sql("update manual_version set status='FAILED' where id=? and status='PROCESSING'").param(id).update();
    }

    @Transactional
    public Manual retry(UUID id, int number) {
        lockProject(id);
        var version = version(id, number);
        if (version.archived()) throw new ResponseStatusException(CONFLICT);
        if (version.status() == Status.EMPTY) {
            throw new ResponseStatusException(CONFLICT, "正文为空，请更换文件重新上传");
        }
        db.sql("update manual_version set status='RECEIVED' where id=? and status='FAILED'").param(version.id()).update();
        return get(id);
    }

    // Called in the item transaction. Replacing passages and completing the item commit together.
    public enum Reindex { READY, EMPTY, CHANGED }
    public Reindex reindex(String owner, UUID version) {
        var manual = db.sql("""
                select id from project_manual where owner=? and id=(
                    select project_id from manual_version where id=?) for update
                """).params(owner, version).query(UUID.class).optional();
        if (manual.isEmpty()) return Reindex.CHANGED;
        var current = db.sql("""
                select status from manual_version where id=? and not archived
                and version_number=(select max(version_number) from manual_version where project_id=?) for update
                """).params(version, manual.get()).query(Status.class).optional();
        if (current.isEmpty() || current.get() == Status.RECEIVED || current.get() == Status.PROCESSING)
            return Reindex.CHANGED;
        if (current.get() == Status.EMPTY) return Reindex.EMPTY;
        db.sql("delete from passage where version_id=?").param(version).update();
        index(version);
        if (!"READY".equals(db.sql("select status from manual_version where id=?").param(version).query(String.class).single()))
            throw new IllegalStateException("Incomplete index");
        return Reindex.READY;
    }

    @Transactional
    public void index(UUID id) {
        String source = sourceText(id);
        String content = source.startsWith("\uFEFF") ? source.substring(1) : source;
        if (!ManualMarkdown.hasBody(ManualMarkdown.PARSER.parse(content))) {
            db.sql("update manual_version set status='EMPTY' where id=?").param(id).update();
            return;
        }
        var passages = ManualMarkdown.indexedPassages(source).iterator();
        int position = 0;
        while (passages.hasNext()) {
            db.sql("insert into passage(version_id,position,body) values(?,?,?)")
                    .params(id, position++, passages.next().text()).update();
        }
        db.sql("update manual_version set status=? where id=?")
                .params((position == 0 ? Status.EMPTY : Status.READY).name(), id).update();
    }
}
