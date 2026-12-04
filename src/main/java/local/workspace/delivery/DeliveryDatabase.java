package local.workspace.delivery;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class DeliveryDatabase {
    final JdbcTemplate db;
    final TransactionTemplate tx;

    DeliveryDatabase(@Value("${delivery.jdbc-url}") String url, @Value("${delivery.db-user:}") String user,
                     @Value("${delivery.db-password:}") String password) {
        var data = new DriverManagerDataSource(url, user, password);
        db = new JdbcTemplate(data);
        tx = new TransactionTemplate(new DataSourceTransactionManager(data));
        tx.executeWithoutResult(status -> {
            if (url.startsWith("jdbc:postgresql:")) db.execute("select pg_advisory_xact_lock(763488021)");
            var scripts = new ResourceDatabasePopulator(new ClassPathResource("delivery/schema.sql"));
            scripts.setSqlScriptEncoding("UTF-8");
            scripts.execute(data);
            if (db.queryForObject("select count(*) from replay_installation", Integer.class) == 0) {
                scripts.setScripts(new ClassPathResource("delivery/payment-replay.sql"));
                scripts.execute(data);
            }
        });
    }
}
