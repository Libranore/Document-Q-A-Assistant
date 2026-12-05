package local.workspace.delivery;

import com.fasterxml.jackson.databind.*;
import java.io.IOException;
import java.net.*;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.time.*;
import java.util.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class GitLab {
    private final HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
    private final ObjectMapper json;
    final String host;
    GitLab(ObjectMapper json,@Value("${delivery.gitlab-url:https://gitlab.com}") String host) {
        this.json=json;
        this.host=host.replaceFirst("/+$","");
        var uri=URI.create(this.host);
        if (!"https".equals(uri.getScheme()) && !("http".equals(uri.getScheme()) && Set.of("localhost","127.0.0.1","[::1]").contains(uri.getHost())))
            throw new IllegalArgumentException("GitLab requires HTTPS");
    }
    static String encode(String s) { return URLEncoder.encode(s,StandardCharsets.UTF_8).replace("+","%20"); }
    static String project(String repository) { return "/projects/"+encode(repository); }
    static String mr(String repository,int iid) { return project(repository)+"/merge_requests/"+iid; }
    static String file(String repository,String path,String sha) { return project(repository)+"/repository/files/"+encode(path)+"?ref="+encode(sha); }
    JsonNode get(String token,String endpoint) { return read(token,endpoint,false).body; }
    JsonNode optional(String token,String endpoint) { return read(token,endpoint,true).body; }
    private record Page(JsonNode body,String next) {}
    private Page read(String token,String endpoint,boolean optional) {
        var request=HttpRequest.newBuilder(URI.create(host+"/api/v4"+endpoint)).timeout(Duration.ofSeconds(15))
            .header("PRIVATE-TOKEN",token).GET().build();
        try {
            var response=client.send(request,HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            int status=response.statusCode();
            if (optional && (status==403 || status==404)) return new Page(json.nullNode(),"");
            if (status!=200) throw new ResponseStatusException(status==403 || status==404 || status==401 ? FORBIDDEN : BAD_GATEWAY);
            return new Page(json.readTree(response.body()),response.headers().firstValue("x-next-page").orElse(""));
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt(); throw new ResponseStatusException(SERVICE_UNAVAILABLE);
        } catch (IOException e) { throw new ResponseStatusException(BAD_GATEWAY); }
    }
    List<JsonNode> list(String token,String endpoint) {
        return pages(token,endpoint,false);
    }
    List<JsonNode> optionalList(String token,String endpoint) {return pages(token,endpoint,true);}
    private List<JsonNode> pages(String token,String endpoint,boolean optional) {
        var rows=new ArrayList<JsonNode>();
        int page=1;
        while(true) {
            var response=read(token,endpoint+(endpoint.contains("?")?"&":"?")+"per_page=100&page="+page,optional);
            if(response.body.isNull()) return List.of();
            if (!response.body.isArray()) throw new ResponseStatusException(BAD_GATEWAY);
            response.body.forEach(rows::add);
            if (response.next.isEmpty() && response.body.size()<100) return rows;
            page++;
        }
    }
    static String original(JsonNode file) {
        return new String(Base64.getMimeDecoder().decode(file.required("content").asText()),StandardCharsets.UTF_8);
    }
}
