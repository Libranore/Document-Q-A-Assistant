package local.workspace;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
@RequestMapping("/api/conversations/{id}/reference")
class PersonalHistoryLinks {
    private final JdbcClient db;
    private final PersonalScope scope;
    private final Conversations conversations;
    private final Manuals manuals;

    PersonalHistoryLinks(JdbcClient db,PersonalScope scope,Conversations conversations,Manuals manuals) {
        this.db=db;
        this.scope=scope;
        this.conversations=conversations;
        this.manuals=manuals;
    }

    record Link(UUID source) {}
    record Anchor(UUID source,UUID turn,UUID version) {}
    record Source(UUID id,String question,List<Conversations.Turn> turns) {}

    private UUID root(UUID id) {
        return db.sql("""
            select t.id from conversation_turn t join conversation c on c.id=t.conversation_id
            where c.id=? and c.owner=? order by t.turn_order limit 1
            """).params(id,scope.owner()).query(UUID.class).optional()
            .orElseThrow(()->new ResponseStatusException(NOT_FOUND));
    }

    private Anchor anchor(UUID root) {
        return db.sql("""
            select t.conversation_id,t.id,l.link_version from personal_history_link l
            join conversation_turn t on l.source_turn=t.id where l.root_turn=?
            """).param(root).query((rs,i)->new Anchor(rs.getObject(1,UUID.class),rs.getObject(2,UUID.class),rs.getObject(3,UUID.class)))
            .optional().orElse(null);
    }

    private void checkQuote(JsonNode quote) {
        var ref=quote.path("citation");
        var passage=manuals.source(UUID.fromString(ref.path("manualId").asText()),
            ref.path("version").asInt(1),ref.path("position").asInt(-1));
        int start=ref.path("start").asInt(-1), end=ref.path("end").asInt(-1);
        if(start<0 || end<=start || end>passage.passageEnd()-passage.passageStart() ||
            !passage.text().substring(passage.passageStart()+start,passage.passageStart()+end)
                .strip().equals(quote.path("text").asText().strip()))
            throw new ResponseStatusException(CONFLICT);
    }

    private Source verified(UUID id,UUID through) {
        var turns=new ArrayList<Conversations.Turn>();
        var checked=new HashMap<UUID,Manuals.Manual>();
        for(var turn:conversations.history(id)) {
            if("RUNNING".equals(turn.status())) throw new ResponseStatusException(CONFLICT);
            for(var event:turn.events()) {
                switch(event.path("type").asText()) {
                    case "scope" -> {
                        for(var entry:event.path("scope")) {
                            var manual=checked.computeIfAbsent(UUID.fromString(entry.path("id").asText()),manuals::get);
                            if(manual.versions().stream().noneMatch(v->v.number()==entry.path("version").asInt(1)
                                    && v.status()==Manuals.Status.READY)) throw new ResponseStatusException(CONFLICT);
                        }
                    }
                    case "supported", "conflict" -> {
                        var item=event.path("item");
                        if(item.has("sources")) item.get("sources").forEach(this::checkQuote);
                        else checkQuote(item);
                    }
                }
            }
            turns.add(turn);
            if(turn.id().equals(through)) break;
        }
        if(turns.isEmpty() || through!=null && !turns.get(turns.size()-1).id().equals(through))
            throw new ResponseStatusException(NOT_FOUND);
        return new Source(id,turns.get(0).question(),turns);
    }

    @PostMapping
    @ResponseStatus(NO_CONTENT)
    @Transactional
    public void link(@PathVariable UUID id,@RequestBody Link link) {
        if(link.source==null || id.equals(link.source)) throw new ResponseStatusException(BAD_REQUEST);
        if(db.sql("select id from conversation where owner=? and id in (?,?) order by id for update")
            .params(scope.owner(),id,link.source).query(UUID.class).list().size()!=2)
            throw new ResponseStatusException(NOT_FOUND);
        var root=root(id);
        if(anchor(root)!=null) throw new ResponseStatusException(CONFLICT);
        var source=verified(link.source,null);
        db.sql("insert into personal_history_link(root_turn,source_turn) values(?,?)")
            .params(root,source.turns.get(source.turns.size()-1).id()).update();
    }

    @GetMapping
    ResponseEntity<Source> read(@PathVariable UUID id) {
        var root=root(id);
        var anchor=anchor(root);
        if(anchor==null) return ResponseEntity.noContent().build();
        Source source;
        try {
            source=verified(anchor.source,anchor.turn);
        } catch(ResponseStatusException e) {
            if(e.getStatusCode()!=NOT_FOUND && e.getStatusCode()!=CONFLICT) throw e;
            source=null;
        }
        if(!root.equals(root(id)) || !anchor.equals(anchor(root))) throw new ResponseStatusException(CONFLICT);
        return ResponseEntity.status(source==null?CONFLICT:OK)
            .header("X-History-Link-Version",anchor.version.toString()).body(source);
    }

    @DeleteMapping
    @ResponseStatus(NO_CONTENT)
    void unlink(@PathVariable UUID id,@RequestHeader(value="X-History-Link-Version",required=false) UUID version) {
        var root=root(id);
        if(version==null || db.sql("delete from personal_history_link where root_turn=? and link_version=?")
                .params(root,version).update()!=1) throw new ResponseStatusException(PRECONDITION_FAILED);
    }
}
