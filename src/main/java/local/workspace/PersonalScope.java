package local.workspace;

import local.workspace.delivery.Accounts;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;
import org.springframework.web.context.request.*;

@Component
class PersonalScope {
    private final boolean multiUser;
    PersonalScope(Environment env) { multiUser=env.containsProperty("delivery.jdbc-url"); }
    boolean multiUser() { return multiUser; }
    String owner() {
        if(!multiUser) return "";
        var attributes=(ServletRequestAttributes)RequestContextHolder.currentRequestAttributes();
        return Accounts.current(attributes.getRequest());
    }
}
