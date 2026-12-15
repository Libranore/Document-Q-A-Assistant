package local.workspace.delivery;

import java.util.*;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.env.EnvironmentPostProcessor;
import org.springframework.core.env.*;

/** Keep the original H2 URL for import. The personal workspace and projects then share the target database. */
public class WorkspaceStorage implements EnvironmentPostProcessor {
    @Override public void postProcessEnvironment(ConfigurableEnvironment env,SpringApplication application) {
        String target=env.getProperty("delivery.jdbc-url");
        if(target==null) return;
        Map<String,Object> props=new HashMap<>();
        props.put("delivery.legacy-required",env.getProperty("delivery.legacy-required",
            Boolean.toString(env.containsProperty("delivery.legacy-url"))));
        props.put("delivery.legacy-url",env.getProperty("delivery.legacy-url",env.getProperty("spring.datasource.url","jdbc:h2:file:./data/manuals")));
        props.put("delivery.legacy-user",env.getProperty("delivery.legacy-user",env.getProperty("spring.datasource.username","")));
        props.put("delivery.legacy-password",env.getProperty("delivery.legacy-password",env.getProperty("spring.datasource.password","")));
        props.put("spring.datasource.url",target);
        props.put("spring.datasource.username",env.getProperty("delivery.db-user",""));
        props.put("spring.datasource.password",env.getProperty("delivery.db-password",""));
        props.put("spring.sql.init.schema-locations","classpath:delivery/personal.sql");
        props.put("spring.sql.init.mode","always");
        env.getPropertySources().addFirst(new MapPropertySource("personal-workspace-target",props));
    }
}
