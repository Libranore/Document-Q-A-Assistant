package local.workspace.delivery;

import org.springframework.beans.factory.annotation.Value;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.UUID;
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

    DeliveryDatabase(@Value("${delivery.jdbc-url}") String url, DataSource data,ObjectMapper json) {
        postgres=url.startsWith("jdbc:postgresql:");
        db = new JdbcTemplate(data);
        tx = new TransactionTemplate(new DataSourceTransactionManager(data));
        tx.executeWithoutResult(status -> {
            if (postgres) db.execute("select pg_advisory_xact_lock(763488021)");
            var scripts = new ResourceDatabasePopulator(new ClassPathResource("delivery/schema.sql"));
            scripts.setSqlScriptEncoding("UTF-8");
            scripts.execute(data);
            backfillPersonalCitations(json);
            if(postgres) db.execute("create extension if not exists vector");
            db.execute("create table if not exists delivery_embedding (digest varchar(64) primary key, embedding "+
                (postgres?"vector(256)":"varchar(4096)")+" not null)");
            if (db.queryForObject("select count(*) from replay_installation", Integer.class) == 0) {
                scripts.setScripts(new ClassPathResource("delivery/payment-replay.sql"));
                scripts.execute(data);
            }
        });
        DeliveryMigrations.migrate(data, db);
        tx.executeWithoutResult(status -> {
            if (postgres) db.execute("select pg_advisory_xact_lock(763488021)");
            backfillQuestionTimes(json);
        });
    }

    private void backfillQuestionTimes(ObjectMapper json) {
        String step="historical-question-times";
        if(db.queryForObject("select count(*) from delivery_schema_step where name=?",Integer.class,step)>0) return;
        db.query("""
            select id,payload from delivery_chat c
            where not exists(select 1 from delivery_chat_order o where o.chat=c.id)
            """, rows -> {
            try {
                var time=json.readTree(rows.getString(2)).path("followUp").path("askedAt");
                if(time.isTextual()) db.update("insert into delivery_chat_order(chat,asked_at) values(?,?) on conflict do nothing",
                    rows.getString(1),java.time.OffsetDateTime.parse(time.asText()));
            } catch(com.fasterxml.jackson.core.JsonProcessingException ex) { throw new IllegalStateException(ex); }
        });
        db.update("insert into delivery_schema_step values(?)",step);
    }
    private void backfillPersonalCitations(ObjectMapper json) {
        String step="versioned-personal-citations";
        if(db.queryForObject("select count(*) from delivery_schema_step where name=?",Integer.class,step)>0) return;
        db.query("select id,payload from delivery_chat",rows->{
            var payload=rows.getString("payload");
            com.fasterxml.jackson.databind.JsonNode tree;
            try {tree=json.readTree(payload);} catch(com.fasterxml.jackson.core.JsonProcessingException ex) {throw new IllegalStateException(ex);}
            var answer=tree.has("answer")?tree.path("answer"):tree;
            for(var ref:answer.path("citations")) {
                if(!"personal".equals(ref.path("repository").asText())) continue;
                int version=ref.path("sourceNumber").asInt(ref.path("mr").asInt());
                db.update("""
                    insert into delivery_personal_citation(chat,version_id)
                    select ?,id from manual_version where project_id=? and version_number=? on conflict do nothing
                    """,rows.getString("id"),UUID.fromString(ref.path("blob").asText()),version);
            }
        });
        db.update("insert into delivery_schema_step values(?)",step);
    }
}
