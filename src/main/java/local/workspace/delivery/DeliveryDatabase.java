package local.workspace.delivery;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import javax.sql.DataSource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

@Component
@org.springframework.boot.sql.init.dependency.DependsOnDatabaseInitialization
@ConditionalOnProperty(name="delivery.jdbc-url")
class DeliveryDatabase {
    final boolean postgres;
    final JdbcTemplate db;
    final TransactionTemplate tx;

    DeliveryDatabase(@Value("${delivery.jdbc-url}") String url, DataSource data) {
        postgres=url.startsWith("jdbc:postgresql:");
        db = new JdbcTemplate(data);
        tx = new TransactionTemplate(new DataSourceTransactionManager(data));
        tx.executeWithoutResult(status -> {
            if (postgres) db.execute("select pg_advisory_xact_lock(763488021)");
            var scripts = new ResourceDatabasePopulator(new ClassPathResource("delivery/schema.sql"));
            scripts.setSqlScriptEncoding("UTF-8");
            scripts.execute(data);
            if(postgres) db.execute("create extension if not exists vector");
            db.execute("create table if not exists delivery_embedding (digest varchar(64) primary key, embedding "+
                (postgres?"vector(256)":"varchar(4096)")+" not null)");
            if (db.queryForObject("select count(*) from replay_installation", Integer.class) == 0) {
                scripts.setScripts(new ClassPathResource("delivery/payment-replay.sql"));
                scripts.execute(data);
            }
        });
    }
}
