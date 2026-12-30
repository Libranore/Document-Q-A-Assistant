package local.workspace.delivery;

import com.fasterxml.jackson.databind.*;
import java.io.IOException;
import java.net.*;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;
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
    private final Duration timeout;
    GitLab(ObjectMapper json,@Value("${delivery.gitlab-url:https://gitlab.com}") String host,
           @Value("${delivery.gitlab-timeout-ms:15000}") long timeoutMs) {
        timeout=Duration.ofMillis(timeoutMs);
        this.json=json;
        this.host=host.replaceFirst("/+$","");
        var uri=URI.create(this.host);
        if (!"https".equals(uri.getScheme()) && !("http".equals(uri.getScheme()) && Set.of("localhost","127.0.0.1","[::1]").contains(uri.getHost())))
            throw new IllegalArgumentException("GitLab requires HTTPS");
    }
    JsonNode exchange(String form) {
        // Both due credentials and a mid-read 401 can start a one-use rotation. Leave
        // the whole exchange and identity check to the next unbudgeted sync.
        if(todoReads.get()!=null) throw new BudgetExceeded();
        var request=HttpRequest.newBuilder(URI.create(host+"/oauth/token")).timeout(timeout)
            .header("Content-Type","application/x-www-form-urlencoded")
            .POST(HttpRequest.BodyPublishers.ofString(form)).build();
        try {
            var response=client.send(request,HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            if(response.statusCode()!=200) throw new ResponseStatusException(BAD_GATEWAY);
            return json.readTree(response.body());
        } catch(InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new ResponseStatusException(SERVICE_UNAVAILABLE);
        } catch(IOException e) {throw new ResponseStatusException(BAD_GATEWAY);}
    }
    static String encode(String s) { return URLEncoder.encode(s,StandardCharsets.UTF_8).replace("+","%20"); }
    static String project(String repository) { return "/projects/"+encode(repository); }
    static String mr(String repository,int iid) { return project(repository)+"/merge_requests/"+iid; }
    static String file(String repository,String path,String sha) { return project(repository)+"/repository/files/"+encode(path)+"?ref="+encode(sha); }
    // Stored references keep their original paths. Only send repository reads to the pinned ID.
    record Token(String value,boolean oauth,String repository,long id,PersonalAuthorization.Lease lease) {
        Token(String value,boolean oauth,String repository,long id) {this(value,oauth,repository,id,null);}
        Token pin(String path,long number) {return new Token(value,oauth,path,number,lease);}
        @Override public String toString() {return "[redacted]";}
        String route(String endpoint) {
            if(repository==null) return endpoint;
            String root=project(repository);
            if(!endpoint.equals(root) && !endpoint.startsWith(root+"/")) throw new ResponseStatusException(FORBIDDEN);
            return project(Long.toString(id))+endpoint.substring(root.length());
        }
    }
    record Repository(long id,String path,String url) {}
    static boolean validPath(String path) {
        return path!=null && path.length()<=500 && path.matches("[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)+") &&
            Arrays.stream(path.split("/")).noneMatch(part->part.equals(".") || part.equals(".."));
    }
    Repository readable(GitLab.Token token,JsonNode project) {
        var number=project.path("id");
        String path=project.path("path_with_namespace").textValue();
        if(!number.isIntegralNumber() || !number.canConvertToLong() || number.longValue()<=0 || !validPath(path)) return null;
        // Project metadata can be visible even when repository contents are private.
        var tree=optional(token,project(number.asText())+"/repository/tree?per_page=1");
        return tree.isArray()?new Repository(number.longValue(),path,host+"/"+path):null;
    }
    record Identity(long id,String username) {}
    Identity identify(Token token) {
        var user=get(token,"/user");
        long id=userId(user.path("id"));
        String name=user.path("username").textValue();
        if(name==null || name.isBlank() || user.path("bot").asBoolean())
            throw new ResponseStatusException(FORBIDDEN);
        if(!token.oauth()) verifyReadOnly(token,id);
        return new Identity(id,name);
    }
    private static long userId(JsonNode value) {
        if(!value.isIntegralNumber() || !value.canConvertToLong() || value.longValue()<=0)
            throw new ResponseStatusException(FORBIDDEN);
        return value.longValue();
    }
    private void verifyReadOnly(Token token,long id) {
        var info=get(token,"/personal_access_tokens/self");
        var scopes=info.path("scopes");
        if(!info.path("active").booleanValue() || !info.path("revoked").isBoolean() || info.path("revoked").booleanValue() ||
           userId(info.path("user_id"))!=id || !scopes.isArray())
            throw new ResponseStatusException(FORBIDDEN);
        boolean readApi=false;
        for(var scope:scopes) {
            if(!Set.of("read_api","read_user","read_repository","read_registry").contains(scope.asText()))
                throw new ResponseStatusException(FORBIDDEN);
            if("read_api".equals(scope.asText())) readApi=true;
        }
        if(!readApi) throw new ResponseStatusException(FORBIDDEN);
    }
    JsonNode get(Token token,String endpoint) { return read(token,endpoint,false).body; }
    JsonNode optional(Token token,String endpoint) { return read(token,endpoint,true).body; }
    private record Page(JsonNode body,String next) {}
    // Keep repository names, file paths, refs and search parameters out of the trace.
    private static String tool(String endpoint) {
        String path=endpoint.split("\\?",2)[0];
        if(path.contains("/repository/files/")) return "gitlab-file";
        if(path.contains("/versions")) return "gitlab-versions";
        if(path.contains("/notes")) return "gitlab-notes";
        if(path.contains("/approval")) return "gitlab-approval";
        if(path.contains("/issues")) return "gitlab-issue";
        if(path.contains("/jobs")) return "gitlab-job";
        if(path.contains("/pipelines")) return "gitlab-pipeline";
        if(path.contains("/deployments")) return "gitlab-deployment";
        if(path.endsWith("/closes_issues")) return "gitlab-linked-issues";
        if(path.contains("/merge_requests")) return "gitlab-mr";
        return "gitlab-project";
    }
    static final class InvalidCredential extends ResponseStatusException {
        InvalidCredential() {super(FORBIDDEN);}
    }
    // One synchronous projection only. Never share source visibility across calls, pins or leases.
    private final ThreadLocal<TodoReads> todoReads=new ThreadLocal<>();
    static final class BudgetExceeded extends RuntimeException {}
    private record ReadKey(Token token,String endpoint,boolean optional) {}
    record PinnedRead(long repository,String path,JsonNode body) {}
    final class TodoReads implements AutoCloseable {
        private final long started=System.nanoTime();
        private final Map<ReadKey,Page> pages=new HashMap<>();
        private int attempts;
        private long remaining() {
            long nanos=TimeUnit.MILLISECONDS.toNanos(1500)-(System.nanoTime()-started);
            if(nanos<=0) throw new BudgetExceeded();
            return nanos;
        }
        private Page read(ReadKey key) {
            remaining();
            var cached=pages.get(key);
            if(cached!=null) return cached;
            if(++attempts>128) throw new BudgetExceeded();
            var page=fetch(key.token,key.endpoint,key.optional,this);
            pages.put(key,page);
            return page;
        }
        java.util.stream.Stream<PinnedRead> pinned() {
            return pages.entrySet().stream()
                .filter(e->e.getKey().token.repository!=null && !e.getValue().body.isNull()
                        && e.getKey().endpoint.startsWith(project(e.getKey().token.repository)+"/"))
                .map(e->{
                    var key=e.getKey();
                    String path=key.endpoint.substring(project(key.token.repository).length());
                    return new PinnedRead(key.token.id,path,e.getValue().body);
                });
        }
        // HttpRequest.timeout alone need not bound reading the body after the headers.
        private HttpResponse<String> send(HttpRequest request) throws IOException,InterruptedException {
            long wait=remaining();
            var result=client.sendAsync(request,HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
            try {
                return result.get(wait,TimeUnit.NANOSECONDS);
            } catch(ExecutionException e) {
                if(e.getCause() instanceof IOException io) throw io;
                throw new IOException(e.getCause());
            } catch(TimeoutException e) {
                // Local exhaustion must not mark a healthy repository unavailable.
                throw new BudgetExceeded();
            } finally {if(!result.isDone()) result.cancel(true);}
        }
        public void close() {todoReads.remove();}
    }
    TodoReads beginTodos() {
        if(todoReads.get()!=null) throw new IllegalStateException();
        var scope=new TodoReads();
        todoReads.set(scope);
        return scope;
    }
    private Page read(Token token,String endpoint,boolean optional) {
        var scope=todoReads.get();
        return scope==null?fetch(token,endpoint,optional,null):scope.read(new ReadKey(token,endpoint,optional));
    }
    private Page fetch(Token token,String endpoint,boolean optional,TodoReads scope) {
        long start=System.nanoTime();
        String step=DeliveryRuns.id()==null?"gitlab":tool(endpoint);
        DeliveryRuns.event(step,"start",0,1,-1);
        var request=HttpRequest.newBuilder(URI.create(host+"/api/v4"+token.route(endpoint))).timeout(timeout)
            .header(token.oauth?"Authorization":"PRIVATE-TOKEN",token.oauth?"Bearer "+token.value:token.value).GET().build();
        try {
            var response=scope==null?client.send(request,HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8)):scope.send(request);
            int status=response.statusCode();
            DeliveryRuns.event(step,status==200?"ok":"http-"+status,DeliveryRuns.elapsed(start),1,-1);
            if(status==504) throw new ResponseStatusException(GATEWAY_TIMEOUT);
            if (optional && (status==403 || status==404)) return new Page(json.nullNode(),"");
            if(status==401) {
                if(token.lease!=null) token.lease.invalidate();
                throw new InvalidCredential();
            }
            if (status!=200) throw new ResponseStatusException(status==403 || status==404 ? FORBIDDEN : BAD_GATEWAY);
            if(token.lease!=null) GitLabReadGuard.receivedPersonalData();
            return new Page(json.readTree(response.body()),response.headers().firstValue("x-next-page").orElse(""));
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt(); throw new ResponseStatusException(SERVICE_UNAVAILABLE);
        } catch (HttpTimeoutException ex) {
            DeliveryRuns.event(step,"timeout",DeliveryRuns.elapsed(start),1,-1);
            throw new ResponseStatusException(GATEWAY_TIMEOUT);
        } catch (IOException e) {
            DeliveryRuns.event(step,"failed",DeliveryRuns.elapsed(start),1,-1);
            throw new ResponseStatusException(BAD_GATEWAY);
        }
    }
    List<JsonNode> list(Token token,String endpoint) {
        return pages(token,endpoint,false);
    }
    List<JsonNode> optionalList(Token token,String endpoint) {return pages(token,endpoint,true);}
    private List<JsonNode> pages(Token token,String endpoint,boolean optional) {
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
