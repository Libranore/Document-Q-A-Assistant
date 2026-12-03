package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpSession;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Map;
import static local.workspace.delivery.ReplayStore.*;
import static org.springframework.http.HttpStatus.*;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
@RequestMapping(ReplayStore.PROJECT)
class ReplayController {
    private final ReplayStore store;
    private final DecisionInquiry inquiry;
    private final Map<String,String> passwords;
    ReplayController(ReplayStore store, DecisionInquiry inquiry,
                     @Value("${delivery.reviewer-password:}") String reviewer,
                     @Value("${delivery.sandbox-password:}") String sandbox) {
        this.store = store;
        this.inquiry = inquiry;
        this.passwords = Map.of("reviewer", reviewer, "sandbox", sandbox);
    }
    record Login(String member, String password) {}
    record Question(String question, String conversationId, Snapshot snapshot) {}

    @PostMapping(value="/session", consumes="application/json")
    Map<String,String> login(@RequestBody Login login, HttpServletRequest request) {
        String expected = login.member == null ? "" : passwords.getOrDefault(login.member, "");
        if (expected.isBlank() || login.password == null || !MessageDigest.isEqual(
            expected.getBytes(StandardCharsets.UTF_8), login.password.getBytes(StandardCharsets.UTF_8)))
            throw new ResponseStatusException(UNAUTHORIZED);
        var old = request.getSession(false);
        if (old != null) old.invalidate();
        request.getSession().setAttribute("replayMember", login.member);
        return Map.of("member", login.member);
    }
    private String member(HttpServletRequest request) {
        HttpSession session = request.getSession(false);
        if (session == null || !(session.getAttribute("replayMember") instanceof String member))
            throw new ResponseStatusException(UNAUTHORIZED);
        return member;
    }
    @GetMapping("/session")
    Map<String,String> session(HttpServletRequest req) { return Map.of("member", member(req)); }

    @DeleteMapping("/session")
    void logout(HttpServletRequest req) {
        if (req.getSession(false) != null) req.getSession(false).invalidate();
    }
    @PostMapping(value="/questions", consumes="application/json")
    Conversation ask(@RequestBody Question input, HttpServletRequest req) {
        String member = member(req);
        if (input.question == null || input.question.isBlank() || input.question.length() > 500)
            throw new ResponseStatusException(BAD_REQUEST);
        return store.append(member, input.conversationId, history -> {
            Turn previous = history.isEmpty() ? null : history.get(history.size()-1);
            Snapshot snapshot = input.snapshot != null ? input.snapshot : previous == null ? Snapshot.approved : previous.snapshot();
            return inquiry.ask(member, snapshot, input.question.strip(), previous);
        });
    }
    @PostMapping(value="/misquoted", consumes="application/json")
    Conversation misquoted(HttpServletRequest req) {
        String member = member(req);
        return store.append(member, null, history -> inquiry.misquoted(member, Snapshot.approved));
    }
    @GetMapping("/conversations/{id}")
    Conversation conversation(@PathVariable String id, HttpServletRequest req) { return store.conversation(member(req), id); }

    @GetMapping("/evidence/{id}")
    Source source(@PathVariable String id, @RequestParam(defaultValue="approved") Snapshot snapshot,
                  HttpServletRequest req) { return store.source(member(req), snapshot, id); }

    @ModelAttribute
    void privateResponse(jakarta.servlet.http.HttpServletResponse response) {
        response.setHeader("Cache-Control", "no-store");
    }
}
