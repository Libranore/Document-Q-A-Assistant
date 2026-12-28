package local.workspace.delivery;

import java.net.URI;
import java.util.Set;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class OAuthSettings {
    final String client,secret,redirect;
    private final String instance;
    OAuthSettings(GitLab git,@Value("${delivery.oauth-client-id:}") String client,
                  @Value("${delivery.oauth-client-secret:}") String secret,
                  @Value("${delivery.oauth-redirect-uri:}") String redirect) {
        this.client=client;
        this.secret=secret;
        this.redirect=redirect;
        instance=git.host;
        if(!client.isBlank() || !redirect.isBlank()) {
            var uri=URI.create(redirect);
            boolean secure="https".equals(uri.getScheme()) || "http".equals(uri.getScheme()) &&
                Set.of("127.0.0.1","localhost","[::1]").contains(uri.getHost());
            if(client.isBlank() || !secure || uri.getHost()==null || uri.getUserInfo()!=null ||
               !"/api/gitlab/callback".equals(uri.getPath()) || uri.getQuery()!=null || uri.getFragment()!=null)
                throw new IllegalArgumentException("Check DELIVERY_OAUTH_CLIENT_ID and DELIVERY_OAUTH_REDIRECT_URI");
        }
    }
    String clientParameters() {
        return "client_id="+GitLab.encode(client)+"&redirect_uri="+GitLab.encode(redirect);
    }
    boolean enabled() {return !client.isBlank();}
    String scope(String account) {return "oauth/"+instance+"/"+account;}
}
