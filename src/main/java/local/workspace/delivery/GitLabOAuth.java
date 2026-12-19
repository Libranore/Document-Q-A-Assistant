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
    private record Pending(String project,String account,String state,String verifier,Instant expires,boolean migrate,long revision) {}
    private static String nonce() {
        byte[] bytes=new byte[32];
        RANDOM.nextBytes(bytes);
        return BASE64.encodeToString(bytes);
    }
    @GetMapping("/api/gitlab")
    RepositorySync.Authorization authorization(HttpServletRequest request) {
        String account=Accounts.current(request);
        sync.personal.check(account);
        return sync.authorization(account);
    }
    @DeleteMapping({"/api/gitlab","/api/projects/{project}/gitlab"})
    void unbind(@PathVariable(required=false) String project,HttpServletRequest request) {
        String account=Accounts.current(request);
        if(project!=null) projects.require(project,account);
        long revision=sync.personal.revision(account);
        data.tx.executeWithoutResult(tx->{
            sync.personal.advance(account,revision);
            data.db.update("delete from delivery_gitlab_binding where account=? and instance=?",account,sync.git.host);
            sync.invalidatePersonalConnections(account);
        });
        request.getSession(false).removeAttribute(KEY);
    }

    @PostMapping(value={"/api/gitlab/authorize","/api/projects/{project}/gitlab/authorize"},consumes="application/json")
    Map<String,String> authorize(@PathVariable(required=false) String project,@RequestParam(defaultValue="false") boolean migrate,
                                 HttpServletRequest request) throws NoSuchAlgorithmException {
        String account=Accounts.current(request);
        if(project!=null) projects.require(project,account);
        if(!settings.enabled()) throw new ResponseStatusException(SERVICE_UNAVAILABLE);
        var pending=new Pending(project,account,nonce(),nonce(),Instant.now().plusSeconds(600),migrate,sync.personal.revision(account));
        var challenge=MessageDigest.getInstance("SHA-256").digest(pending.verifier.getBytes(StandardCharsets.US_ASCII));
        var session=request.getSession(false);
        synchronized(session) {session.setAttribute(KEY,pending);}
        return Map.of("url",sync.git.host+"/oauth/authorize?"+settings.clientParameters()+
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
    @PostMapping(value={"/api/gitlab/token","/api/projects/{project}/gitlab/token"},consumes="application/json")
    RepositorySync.Authorization manual(@PathVariable(required=false) String project,@RequestBody RepositorySync.Credential input,
                                         @RequestParam(defaultValue="false") boolean migrate,
                                         HttpServletRequest request) {
        String account=Accounts.current(request);
        if(project!=null) projects.require(project,account);
        var token=input.personalToken();
        var pending=new Pending(project,account,nonce(),null,Instant.now().plusSeconds(600),migrate,sync.personal.revision(account));
        var session=request.getSession(false);
        synchronized(session) {session.setAttribute(KEY,pending.state);}
        try {
            save(pending,new PersonalAuthorization.Grant(token,null,null),request);
        } catch(DuplicateKeyException e) {
            throw new ResponseStatusException(CONFLICT);
        }
        if(project!=null) sync.reconcile(project,account);
        return sync.authorization(account);
    }
    private void bind(Pending pending,String code,HttpServletRequest request) {
        var grant=sync.personal.exchange("grant_type=authorization_code&code="+encode(code)+"&code_verifier="+pending.verifier);
        save(pending,grant,request);
    }
    private void save(Pending pending,PersonalAuthorization.Grant grant,HttpServletRequest request) {
        var token=grant.token();
        var git=sync.git;
        var user=git.identify(token);
        String method=token.oauth()?"OAUTH":"TOKEN";
        String account=pending.account,project=pending.project,scope=settings.scope(account);
        String credential=tokens.seal(scope,token.value());
        String refresh=grant.refresh()==null?null:tokens.seal(scope+"/refresh",grant.refresh());
        var session=request.getSession(false);
        if(session==null) throw new ResponseStatusException(UNAUTHORIZED);
        data.tx.executeWithoutResult(tx->{
            if(project!=null && data.db.queryForList("select account from delivery_member where project=? and account=? and accepted=true for update",
                    String.class,project,account).isEmpty()) throw new ResponseStatusException(NOT_FOUND);
            sync.personal.advance(account,pending.revision);
            sync.personal.requireAvailable(account,user.id());
            // Explicit migration accepts the verified identity even if it cannot read the old repository.
            if(project!=null && !pending.migrate) sync.verifyReplacement(project,account,token);
            synchronized(session) {
                if(!account.equals(Accounts.current(request)) || !pending.expires.isAfter(Instant.now()) ||
                   !pending.state.equals(session.getAttribute(KEY))) throw new ResponseStatusException(UNAUTHORIZED);
                session.removeAttribute(KEY);
            }
            // Both uniqueness constraints apply even when callbacks arrive on different servers.
            if(data.db.update("""
                update delivery_gitlab_binding set username=?,credential=?,refresh_credential=?,expires_at=?,method=?
                where account=? and instance=? and user_id=?
                """,user.username(),credential,refresh,grant.expiry(),method,account,git.host,user.id())==0)
                data.db.update("""
                    insert into delivery_gitlab_binding(account,instance,user_id,username,credential,refresh_credential,expires_at,method)
                    values(?,?,?,?,?,?,?,?)
                    """,account,git.host,user.id(),user.username(),credential,refresh,grant.expiry(),method);
            sync.activatePersonal(project,account);
        });
    }
}
