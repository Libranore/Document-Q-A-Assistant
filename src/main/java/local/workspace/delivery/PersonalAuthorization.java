package local.workspace.delivery;

import java.time.Instant;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;
import static local.workspace.delivery.GitLab.encode;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class PersonalAuthorization {
    private final DeliveryDatabase data;
    private final MemberTokens tokens;
    private final OAuthSettings settings;
    private final GitLab git;
    private final TransactionTemplate rotation;

    PersonalAuthorization(DeliveryDatabase data,MemberTokens tokens,OAuthSettings settings,GitLab git) {
        this.data=data; this.tokens=tokens; this.settings=settings; this.git=git;
        // A one-use refresh token must stay rotated even if a surrounding task rolls back.
        rotation=new TransactionTemplate(data.tx.getTransactionManager());
        rotation.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
    }

    long revision(String account) {
        return data.db.queryForObject("select gitlab_revision from delivery_account where account=?",Long.class,account);
    }
    void lockRevision(String account) {
        data.db.queryForObject("select gitlab_revision from delivery_account where account=? for update",Long.class,account);
    }
    record ReadVersion(long revision,boolean expired) {}
    ReadVersion readVersion(String account) {
        return data.db.queryForObject("""
            select a.gitlab_revision,b.expires_at=0 from delivery_account a
            left join delivery_gitlab_binding b on b.account=a.account and b.instance=? where a.account=?
            """,(r,i)->new ReadVersion(r.getLong(1),r.getBoolean(2)),git.host,account);
    }
    void advance(String account,long expected) {
        if(data.db.update("update delivery_account set gitlab_revision=gitlab_revision+1 where account=? and gitlab_revision=?",
                account,expected)==0) throw new ResponseStatusException(CONFLICT);
    }

    // Serialize the first claim across both authorization entry points, even on different app servers.
    // Only active connection rows and personal bindings own the identity. A lock row grants no access.
    void requireAvailable(String account,long user) {
        data.db.update("insert into delivery_gitlab_identity_lock(instance,user_id) values(?,?) on conflict do nothing",git.host,user);
        data.db.queryForObject("select user_id from delivery_gitlab_identity_lock where instance=? and user_id=? for update",
            Long.class,git.host,user);
        if(!data.db.queryForList("""
            select account from delivery_gitlab_binding where instance=? and user_id=? and account<>?
            union all
            select c.account from delivery_connection c join delivery_project p on p.id=c.project
            where p.gitlab_host=? and c.legacy_user_id=? and c.oauth=false and c.account<>?
            """,String.class,git.host,user,account,git.host,user,account).isEmpty()) throw new ResponseStatusException(CONFLICT);
    }

    record Grant(GitLab.Token token,String refresh,Long expiry) {
        @Override public String toString() {return "[redacted]";}
    }
    Grant exchange(String parameters) {
        var grant=git.exchange(settings.clientParameters()+"&"+parameters+
            (settings.secret.isBlank()?"":"&client_secret="+encode(settings.secret)));
        String value=grant.path("access_token").asText("");
        String refresh=grant.path("refresh_token").asText(null);
        if(!value.matches("[!-~]{1,2048}") || !"read_api".equals(grant.path("scope").asText()) ||
            !"bearer".equalsIgnoreCase(grant.path("token_type").asText()) ||
            refresh!=null && !refresh.matches("[!-~]{1,2048}")) throw new ResponseStatusException(BAD_GATEWAY);
        long now=Instant.now().getEpochSecond();
        Long expiry=grant.hasNonNull("expires_in")?grant.path("created_at").asLong(now)+grant.get("expires_in").asLong():null;
        if(expiry!=null && expiry<=now) throw new ResponseStatusException(BAD_GATEWAY);
        return new Grant(new GitLab.Token(value,true,null,0),refresh,expiry);
    }

    private record Binding(long user,String credential,String refresh,Long expiry,boolean oauth) {
        boolean due() {return expiry!=null && expiry>0 && expiry<=Instant.now().getEpochSecond();}
        boolean expired() {return Long.valueOf(0).equals(expiry);}
        @Override public String toString() {return "[redacted]";}
    }
    private Binding binding(String account,boolean lock) {
        return data.db.query("""
            select user_id,credential,refresh_credential,expires_at,method from delivery_gitlab_binding
            where account=? and instance=?
            """+(lock?" for update":""),(r,i)->new Binding(r.getLong(1),r.getString(2),r.getString(3),
                r.getObject(4,Long.class),"OAUTH".equals(r.getString(5))),account,git.host).stream().findFirst().orElse(null);
    }
    GitLab.Token current(String account) {
        var b=binding(account,false);
        if(b!=null && b.due()) b=rotation.execute(tx->renew(account));
        if(b==null || b.expired()) return null;
        return new GitLab.Token(tokens.open(settings.scope(account),b.credential),b.oauth,null,0,
            new Lease(this,account,b.credential));
    }
    record Lease(PersonalAuthorization owner,String account,String credential) {
        void invalidate() {
            owner.rotation.executeWithoutResult(tx->{
                var current=owner.binding(account,true);
                if(current==null || !credential.equals(current.credential)) return;
                // A paginated read can cross the expiry instant after receiving its token.
                if(current.due()) owner.renew(account);
                else owner.expire(account,credential);
            });
        }
        @Override public String toString() {return "[redacted]";}
    }
    private void expire(String account,String credential) {
        // A late 401 from a previous grant must not disable the replacement.
        data.db.update("""
            update delivery_gitlab_binding set expires_at=0,refresh_credential=null
            where account=? and instance=? and credential=?
            """,account,git.host,credential);
    }
    private Binding renew(String account) {
        var b=binding(account,true);
        if(b==null || !b.due()) return b;
        String scope=settings.scope(account);
        if(b.oauth && settings.enabled() && b.refresh!=null) {
            try {
                var grant=exchange("grant_type=refresh_token&refresh_token="+encode(tokens.open(scope+"/refresh",b.refresh)));
                var user=git.identify(grant.token);
                if(user.id()==b.user) {
                    data.db.update("""
                        update delivery_gitlab_binding set username=?,credential=?,refresh_credential=?,expires_at=?
                        where account=? and instance=?
                        """,user.username(),tokens.seal(scope,grant.token.value()),
                        grant.refresh==null?null:tokens.seal(scope+"/refresh",grant.refresh),grant.expiry,account,git.host);
                    return binding(account,false);
                }
            } catch(ResponseStatusException rejected) {
                // Keep the identity reserved. Recovery requires the same GitLab user.
            }
        }
        expire(account,b.credential);
        return null;
    }
    void check(String account) {
        var token=current(account);
        if(token==null) return;
        try {git.identify(token);}
        catch(GitLab.InvalidCredential revoked) { /* The 401 invalidated this lease. */ }
        catch(ResponseStatusException e) {
            if(e.getStatusCode()==FORBIDDEN) token.lease().invalidate();
        }
    }
}
