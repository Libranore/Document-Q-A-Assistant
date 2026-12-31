package local.workspace.delivery;

import org.springframework.web.server.ResponseStatusException;

import static org.springframework.http.HttpStatus.*;

public record ConversationOrganization(String root, String title, boolean favorite, int revision) {
    public record Change(String title, Boolean favorite, Integer revision) {}

    public ConversationOrganization apply(Change edit) {
        if (edit.revision == null || edit.revision < 0 || (edit.title == null) == (edit.favorite == null))
            throw new ResponseStatusException(BAD_REQUEST);
        String name = edit.title == null ? title : edit.title.strip();
        if (name != null && (name.isBlank() || name.length() > 120 || name.chars().anyMatch(Character::isISOControl)))
            throw new ResponseStatusException(BAD_REQUEST);
        boolean star = edit.favorite == null ? favorite : edit.favorite;
        if (star == favorite && java.util.Objects.equals(name, title) && edit.revision <= revision) return this;
        if (edit.revision != revision) throw new ResponseStatusException(CONFLICT);
        return new ConversationOrganization(root, name, star, revision + 1);
    }
}
