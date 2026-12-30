package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import java.util.Set;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
@RequestMapping("/api/workbench/answer-detail")
public class AnswerDetails {
    private final DeliveryDatabase data;
    AnswerDetails(DeliveryDatabase data) { this.data = data; }

    record Preference(String detail) {}

    private static String checked(String value) {
        if (value == null || !Set.of("concise", "standard", "detailed").contains(value))
            throw new ResponseStatusException(BAD_REQUEST);
        return value;
    }

    @GetMapping
    Preference read(HttpServletRequest request) {
        return new Preference(resolve(Accounts.current(request), null));
    }

    @PostMapping
    Preference change(@RequestBody Preference input, HttpServletRequest request) {
        var account = Accounts.current(request);
        data.db.update("update delivery_account set answer_detail=? where account=?", checked(input.detail), account);
        return input;
    }

    public String resolve(String account, String override) {
        return override != null ? checked(override) :
            data.db.queryForObject("select answer_detail from delivery_account where account=?", String.class, account);
    }

    // The rendering choice belongs to the original turn, not to the investigation checkpoint.
    void remember(String chat, String detail) {
        data.db.update("insert into chat_detail(chat,detail) values(?,?)", chat, detail);
    }

    String saved(String chat) {
        return data.db.queryForList("select detail from chat_detail where chat=?", String.class, chat)
            .stream().findFirst().orElse("standard");
    }
}
