package local.workspace.delivery;

import jakarta.servlet.http.*;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.time.Instant;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.ResponseEntity;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;
import static local.workspace.delivery.GitLab.encode;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
class GitLabOAuth {
    private static final String KEY=GitLabOAuth.class.getName();
    private static final SecureRandom RANDOM=new SecureRandom();
    private static final Base64.Encoder BASE64=Base64.getUrlEncoder().withoutPadding();
    private final DeliveryDatabase data;
    private final PrivateProjects projects;
    private final RepositorySync sync;
    private final MemberTokens tokens;
    private final OAuthSettings settings;

    GitLabOAuth(DeliveryDatabase data,PrivateProjects projects,RepositorySync sync,MemberTokens tokens,OAuthSettings settings) {
        this.data=data; this.projects=projects; this.sync=sync; this.tokens=tokens; this.settings=settings;
    }
    private record Pending(String project,String account,String state,String verifier,Instant expires) {}
    private static String nonce() {
        byte[] bytes=new byte[32];
        RANDOM.nextBytes(bytes);
        return BASE64.encodeToString(bytes);
    }
    private String clientParameters() {
        return "client_id="+encode(settings.client)+"&redirect_uri="+encode(settings.redirect);
    }
    @GetMapping("/api/gitlab")
    RepositorySync.Authorization authorization(HttpServletRequest request) {
        return sync.authorization(Accounts.current(request));
    }
    @PostMapping(value={"/api/gitlab/authorize","/api/projects/{project}/gitlab/authorize"},consumes="application/json")
    Map<String,String> authorize(@PathVariable(required=false) String project,HttpServletRequest request) throws NoSuchAlgorithmException {
        String account=Accounts.current(request);
        if(project!=null) projects.require(project,account);
        if(!settings.enabled()) throw new ResponseStatusException(SERVICE_UNAVAILABLE);
        var pending=new Pending(project,account,nonce(),nonce(),Instant.now().plusSeconds(600));
        var challenge=MessageDigest.getInstance("SHA-256").digest(pending.verifier.getBytes(StandardCharsets.US_ASCII));
        var session=request.getSession(false);
        synchronized(session) {session.setAttribute(KEY,pending);}
        return Map.of("url",sync.git.host+"/oauth/authorize?"+clientParameters()+
            "&response_type=code&scope=read_api&state="+pending.state+
            "&code_challenge_method=S256&code_challenge="+BASE64.encodeToString(challenge));
    }
    private Pending consume(HttpServletRequest request,String state) {
        String account=Accounts.current(request);
        var session=request.getSession(false);
        synchronized(session) {
            if(!(session.getAttribute(KEY) instanceof Pending pending) || !pending.state.equals(state) ||
                !pending.account.equals(account)) throw new ResponseStatusException(BAD_REQUEST);
            session.setAttribute(KEY,pending.state);
            if(!pending.expires.isAfter(Instant.now())) throw new ResponseStatusException(BAD_REQUEST);
            return pending;
        }
    }
    @GetMapping("/api/gitlab/callback")
    ResponseEntity<Void> callback(@RequestParam String state,@RequestParam(required=false) String code,
                                  @RequestParam(required=false) String error,HttpServletRequest request) {
        var pending=consume(request,state);
        if(pending.project!=null) projects.require(pending.project,pending.account);
        String back=pending.project==null?"/projects.html?account":"/projects.html?project="+encode(pending.project);
        if(error!=null || code==null || code.isBlank()) return redirect(back+"&oauth=cancelled");
        try {
            bind(pending,code,request);
        } catch(DuplicateKeyException e) {
            return redirect(back+"&oauth=conflict");
        } catch(ResponseStatusException e) {
            if(e.getStatusCode()==NOT_FOUND || e.getStatusCode()==UNAUTHORIZED) throw e;
            return redirect(back+(e.getStatusCode()==CONFLICT?"&oauth=conflict":"&oauth=failed"));
        }
        if(pending.project!=null) {
            sync.reconcile(pending.project,pending.account);
            projects.require(pending.project,pending.account);
        }
        return redirect(back);
    }
    private ResponseEntity<Void> redirect(String path) {
        return ResponseEntity.status(SEE_OTHER).location(URI.create(path)).header("Cache-Control","no-store")
            .header("Referrer-Policy","no-referrer").build();
    }
    record ManualToken(String token) {
        @Override public String toString() {return "[redacted]";}
    }
    @PostMapping(value={"/api/gitlab/token","/api/projects/{project}/gitlab/token"},consumes="application/json")
    RepositorySync.Authorization manual(@PathVariable(required=false) String project,@RequestBody ManualToken input,
                                         HttpServletRequest request) {
        String account=Accounts.current(request);
        if(project!=null) projects.require(project,account);
        if(input.token==null || !input.token.matches("[!-~]{1,2048}")) throw new ResponseStatusException(BAD_REQUEST);
        var pending=new Pending(project,account,nonce(),null,Instant.now().plusSeconds(600));
        var session=request.getSession(false);
        synchronized(session) {session.setAttribute(KEY,pending.state);}
        try {
            save(pending,new GitLab.Token(input.token,false,null,0),null,null,request);
        } catch(DuplicateKeyException e) {
            throw new ResponseStatusException(CONFLICT);
        }
        if(project!=null) sync.reconcile(project,account);
        return sync.authorization(account);
    }
    private void verifyReadOnly(GitLab.Token token,long id) {
        var info=sync.git.get(token,"/personal_access_tokens/self");
        var scopes=info.path("scopes");
        if(!info.path("active").asBoolean() || info.path("revoked").asBoolean(true) ||
           info.path("user_id").asLong()!=id || !scopes.isArray())
            throw new ResponseStatusException(FORBIDDEN);
        boolean readApi=false;
        for(var scope:scopes) {
            if(!Set.of("read_api","read_user","read_repository","read_registry").contains(scope.asText()))
                throw new ResponseStatusException(FORBIDDEN);
            if("read_api".equals(scope.asText())) readApi=true;
        }
        if(!readApi) throw new ResponseStatusException(FORBIDDEN);
    }
    private void bind(Pending pending,String code,HttpServletRequest request) {
        var git=sync.git;
        var grant=git.exchange(clientParameters()+"&grant_type=authorization_code&code="+encode(code)+
            "&code_verifier="+pending.verifier+(settings.secret.isBlank()?"":"&client_secret="+encode(settings.secret)));
        String value=grant.path("access_token").asText("");
        if(!value.matches("[!-~]{1,2048}") || !"read_api".equals(grant.path("scope").asText()) ||
            !"bearer".equalsIgnoreCase(grant.path("token_type").asText())) throw new ResponseStatusException(BAD_GATEWAY);
        long now=Instant.now().getEpochSecond();
        Long expiry=grant.hasNonNull("expires_in")?grant.path("created_at").asLong(now)+grant.get("expires_in").asLong():null;
        if(expiry!=null && expiry<=now) throw new ResponseStatusException(BAD_GATEWAY);
        save(pending,new GitLab.Token(value,true,null,0),grant.path("refresh_token").asText(null),expiry,request);
    }
    private void save(Pending pending,GitLab.Token token,String refreshToken,Long expiry,HttpServletRequest request) {
        var git=sync.git;
        var user=git.get(token,"/user");
        long id=user.path("id").longValue();
        String name=user.path("username").textValue();
        if(!user.path("id").isIntegralNumber() || !user.path("id").canConvertToLong() || id<=0 || name==null || name.isBlank())
            throw new ResponseStatusException(FORBIDDEN);
        if(!token.oauth()) verifyReadOnly(token,id);
        String method=token.oauth()?"OAUTH":"TOKEN";
        String account=pending.account,project=pending.project,scope=settings.scope(account);
        String credential=tokens.seal(scope,token.value());
        String refresh=refreshToken==null?null:tokens.seal(scope+"/refresh",refreshToken);
        var session=request.getSession(false);
        if(session==null) throw new ResponseStatusException(UNAUTHORIZED);
        data.tx.executeWithoutResult(tx->{
            if(project!=null && data.db.queryForList("select account from delivery_member where project=? and account=? and accepted=true for update",
                    String.class,project,account).isEmpty()) throw new ResponseStatusException(NOT_FOUND);
            data.db.queryForObject("select account from delivery_account where account=? for update",String.class,account);
            if(project!=null) sync.verifyReplacement(project,account,token);
            synchronized(session) {
                if(!account.equals(Accounts.current(request)) || !pending.expires.isAfter(Instant.now()) ||
                   !pending.state.equals(session.getAttribute(KEY))) throw new ResponseStatusException(UNAUTHORIZED);
                session.removeAttribute(KEY);
            }
            // Both uniqueness constraints apply even when callbacks arrive on different servers.
            if(data.db.update("""
                update delivery_gitlab_binding set username=?,credential=?,refresh_credential=?,expires_at=?,method=?
                where account=? and instance=? and user_id=?
                """,name,credential,refresh,expiry,method,account,git.host,id)==0)
                data.db.update("""
                    insert into delivery_gitlab_binding(account,instance,user_id,username,credential,refresh_credential,expires_at,method)
                    values(?,?,?,?,?,?,?,?)
                    """,account,git.host,id,name,credential,refresh,expiry,method);
            sync.activatePersonal(project,account);
        });
    }
}
