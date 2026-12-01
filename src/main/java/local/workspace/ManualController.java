package local.workspace;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Locale;
import java.util.UUID;

import org.springframework.web.bind.annotation.*;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.server.ResponseStatusException;

import static org.springframework.http.HttpStatus.*;

@RestController
@RequestMapping("/api/manuals")
class ManualController {
    private final Manuals manuals;

    ManualController(Manuals manuals) {
        this.manuals = manuals;
    }

    @GetMapping
    List<Manuals.Manual> list() {
        return manuals.list();
    }

    @PostMapping({"", "/{id}/versions"})
    @ResponseStatus(CREATED)
    Manuals.Manual upload(@PathVariable(required = false) UUID id, @RequestParam MultipartFile file) throws IOException {
        String filename = file.getOriginalFilename();
        if (filename == null || !filename.toLowerCase(Locale.ROOT).matches(".*\\.(md|markdown)")) {
            throw new ResponseStatusException(BAD_REQUEST, "请选择 Markdown 文件");
        }
        try {
            String source = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(file.getBytes())).toString();
            return id == null ? manuals.receive(filename, source) : manuals.append(id, filename, source);
        } catch (CharacterCodingException e) {
            throw new ResponseStatusException(BAD_REQUEST, "请使用 UTF-8 编码");
        }
    }

    @GetMapping("/{id}")
    Manuals.Manual get(@PathVariable UUID id) {
        return manuals.get(id);
    }

    @DeleteMapping("/{id}/versions/{number}")
    Manuals.Manual delete(@PathVariable UUID id, @PathVariable int number) {
        return manuals.tidyVersion(id, number, false);
    }

    @PostMapping("/{id}/versions/{number}/archive")
    Manuals.Manual archive(@PathVariable UUID id, @PathVariable int number) {
        return manuals.tidyVersion(id, number, true);
    }

    @GetMapping("/{id}/passages")
    List<String> search(@PathVariable UUID id, @RequestParam String q, @RequestParam(required = false) Integer version) {
        return manuals.search(id, version, q);
    }

    @GetMapping("/{id}/versions/{number}/source")
    Manuals.VersionText versionText(@PathVariable UUID id, @PathVariable int number) {
        return manuals.versionText(id, number);
    }

    @GetMapping("/{id}/versions/{number}/source/{position}")
    Manuals.Source source(@PathVariable UUID id, @PathVariable int number, @PathVariable int position) {
        return manuals.source(id, number, position);
    }

    @PostMapping({"/{id}/retry", "/{id}/versions/{number}/retry"})
    Manuals.Manual retry(@PathVariable UUID id, @PathVariable(required = false) Integer number) {
        return manuals.retry(id, number == null ? 1 : number);
    }
}
