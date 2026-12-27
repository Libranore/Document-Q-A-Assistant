package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.net.URI;
import org.springframework.core.env.Environment;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.*;
import org.springframework.web.bind.annotation.*;
import org.springframework.stereotype.Component;
import org.springframework.web.cors.CorsUtils;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

@RestController
class Workbench {
    private final Environment env;

    Workbench(Environment env) { this.env = env; }

    // Keep manual bookmarks (including scope and conversation) on the legacy reader.
    @GetMapping(value = "/", produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<?> home(HttpServletRequest request) {
        if (request.getQueryString() == null && env.containsProperty("delivery.jdbc-url")) {
            return legacy(env.getProperty("workbench.enabled", Boolean.class, true)
                ? "/workbench/" : "/projects.html");
        }
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
            .body(new ClassPathResource("static/index.html"));
    }

    @GetMapping(value = {"/workbench", "/workbench/", "/workbench/index.html",
        "/workbench/p/{project:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}}"},
        produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<?> entry() {
        if (!env.containsProperty("delivery.jdbc-url")) return legacy("/");
        if (!env.getProperty("workbench.enabled", Boolean.class, true)) return legacy("/projects.html");
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
            .body(new ClassPathResource("static/workbench/index.html"));
    }

    private ResponseEntity<Void> legacy(String path) {
        return ResponseEntity.status(HttpStatus.FOUND).cacheControl(CacheControl.noStore())
            .location(URI.create(path)).build();
    }
}

@Component
class WorkbenchSession implements WebMvcConfigurer, HandlerInterceptor {
    @Override public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(this).addPathPatterns("/api/projects/*/decision-review");
        registry.addInterceptor(this).addPathPatterns("/api/gitlab/**", "/api/projects/*/gitlab/**");
        registry.addInterceptor(this).addPathPatterns("/api/workbench/**");
        registry.addInterceptor(this).addPathPatterns("/api/projects/*/tasks/*/transfer", "/api/projects/*/tasks/*/cancel");
        registry.addInterceptor(this).addPathPatterns("/api/account-session", "/api/accounts", "/api/projects",
            "/api/projects/*", "/api/projects/*/accept", "/api/projects/*/members", "/api/projects/*/members/*",
            "/api/projects/*/tasks", "/api/projects/*/tasks/sources", "/api/projects/*/tasks/drafts",
            "/api/projects/*/tasks/*/scope", "/api/projects/*/tasks/*/copy", "/api/projects/*/tasks/*/draft",
            "/api/projects/*/tasks/*/start",
            "/api/projects/*/tasks/*/read", "/api/projects/*/tasks/*/complete");
        registry.addInterceptor(this).addPathPatterns("/api/questions", "/api/conversations/**",
            "/api/projects/*/conversations/**", "/api/projects/*/questions", "/api/projects/*/questions/**", "/api/projects/*/repositories");
        registry.addInterceptor(this).addPathPatterns("/api/manuals", "/api/manuals/**",
            "/api/projects/*/folders", "/api/projects/*/documents", "/api/projects/*/documents/**",
            "/api/projects/*/shares", "/api/projects/*/shares/**");
        registry.addInterceptor(this).addPathPatterns("/api/projects/*/repository-coverage/**");
    }

    @Override public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
        response.setHeader("Cache-Control", "no-store");
        String origin = request.getHeader("Origin");
        if (!"GET".equals(request.getMethod()) &&
                ("null".equals(origin) || CorsUtils.isCorsRequest(request) ||
                 "cross-site".equals(request.getHeader("Sec-Fetch-Site")))) {
            response.setStatus(403);
            return false;
        }
        String expected = request.getHeader("X-Session-Generation");
        if (expected != null) {
            var session = request.getSession(false);
            if (session == null || !expected.equals(session.getAttribute("generation"))) {
                response.setStatus(session == null ? 401 : 409);
                return false;
            }
        }
        return true;
    }
}
