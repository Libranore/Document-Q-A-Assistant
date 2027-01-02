package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import java.util.Set;
import java.util.List;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
@RequestMapping("/api/workbench/preferences")
class WorkspacePreferences {
    private final DeliveryDatabase data;
    WorkspacePreferences(DeliveryDatabase data) { this.data = data; }

    record Preferences(String theme, List<String> favorites, List<String> folded) {}
    record Change(String kind, String value, Boolean enabled) {}

    @GetMapping
    Preferences read(HttpServletRequest request) {
        return settings(Accounts.current(request));
    }

    private Preferences settings(String account) {
        String theme = data.db.queryForObject("select workbench_theme from delivery_account where account=?", String.class, account);
        var favorites = data.db.queryForList("""
            select f.project from workbench_favorite f join delivery_member m
                on f.project=m.project and f.account=m.account where m.accepted and f.account=? order by f.project
            """, String.class, account);
        var folded = data.db.queryForList("select section from workbench_fold where account=?", String.class, account);
        return new Preferences(theme, favorites, folded);
    }

    @PostMapping
    Preferences change(@RequestBody Change input, HttpServletRequest request) {
        String account = Accounts.current(request);
        String value = input.value;
        if (input.kind == null || value == null) throw new ResponseStatusException(BAD_REQUEST);
        return data.tx.execute(tx -> {
            switch (input.kind) {
                case "theme" -> {
                    if (!Set.of("浅色", "深色", "跟随系统").contains(value))
                        throw new ResponseStatusException(BAD_REQUEST);
                    data.db.update("update delivery_account set workbench_theme=? where account=?", value, account);
                }
                case "favorite" -> {
                    if (input.enabled == null) throw new ResponseStatusException(BAD_REQUEST);
                    if (data.db.queryForList("""
                        select project from delivery_member where account=? and project=? and accepted for update
                        """, String.class, account, value).isEmpty()) throw new ResponseStatusException(NOT_FOUND);
                    data.db.update(input.enabled
                        ? "insert into workbench_favorite(account, project) values(?,?) on conflict do nothing"
                        : "delete from workbench_favorite where account=? and project=?", account, value);
                }
                case "fold" -> {
                    if (input.enabled == null || !Set.of("projects", "invitations", "continue", "todos").contains(value))
                        throw new ResponseStatusException(BAD_REQUEST);
                    data.db.update(input.enabled
                        ? "insert into workbench_fold(account, section) values(?,?) on conflict do nothing"
                        : "delete from workbench_fold where account=? and section=?", account, value);
                }
                default -> throw new ResponseStatusException(BAD_REQUEST);
            }
            return settings(account);
        });
    }
}
