package local.workspace.delivery;

import java.util.List;
import javax.sql.DataSource;
import org.flywaydb.core.Flyway;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.boot.autoconfigure.ImportAutoConfiguration;
import org.springframework.boot.autoconfigure.flyway.FlywayAutoConfiguration;
import org.springframework.context.annotation.Configuration;

/** Adopt only initialized team databases. Personal-only H2 and import sources never enter Flyway. */
@Configuration(proxyBeanMethods = false)
@ImportAutoConfiguration(exclude = FlywayAutoConfiguration.class)
final class DeliveryMigrations {

    static void migrate(DataSource data, JdbcTemplate db) {
        verifyTaskColumns(db, false);
        verifySyncColumn(db,false);
        if (!Boolean.TRUE.equals(db.queryForObject("""
            select exists(select 1 from delivery_schema_step where name='versioned-personal-citations')
               and exists(select 1 from replay_installation where revision=1)
               and exists(select 1 from workspace_import where singleton=1)
            """, Boolean.class))) {
            throw new IllegalStateException("Incomplete delivery database initialization");
        }
        Flyway.configure().dataSource(data).table("delivery_flyway_history")
            .baselineVersion("0").baselineOnMigrate(true).load().migrate();
        verifyTaskColumns(db, true);
        verifySyncColumn(db,true);
    }

    private static void verifySyncColumn(JdbcTemplate db, boolean migrated) {
        var columns=db.query("""
            select lower(data_type),is_nullable,lower(column_default)
            from information_schema.columns where table_schema=current_schema
            and lower(table_name)='delivery_repository_sync' and lower(column_name)='sync_failed'
            """,(row,index)->"boolean".equals(row.getString(1)) && "NO".equals(row.getString(2))
                && "false".equals(row.getString(3)));
        if((migrated && columns.isEmpty()) || columns.contains(false))
            throw new IllegalStateException("Incompatible delivery_repository_sync.sync_failed");
    }

    // H2 may commit individual DDL statements before interruption. A column that already
    // exists is safe to skip only if its definition agrees with the migration.
    private static void verifyTaskColumns(JdbcTemplate db, boolean migrated) {
        var columns = db.query("""
            select lower(column_name), lower(data_type), is_nullable, character_maximum_length, column_default
            from information_schema.columns where table_schema=current_schema and lower(table_name)='delivery_task'
            """, (row, index) -> {
            String name = row.getString(1);
            String type = row.getString(2);
            boolean nullable = "YES".equals(row.getString(3));
            boolean valid = switch (name) {
                case "completed" -> !nullable && type.equals("boolean");
                case "draft_version", "viewed_revision" -> nullable && type.equals("integer");
                case "cancellation_reason" -> nullable && (type.equals("text") || type.equals("character varying"));
                case "owner_account", "viewed_by", "viewed_at" ->
                    nullable == !name.equals("owner_account") && type.equals("character varying") && row.getLong(4) == 64;
                case "responsibility_version" -> !nullable && type.equals("integer") && "0".equals(row.getString(5));
                default -> true;
            };
            if (!valid) throw new IllegalStateException("Incompatible delivery_task column: " + name);
            return name;
        });
        if (!columns.containsAll(List.of("completed", "draft_version", "cancellation_reason", "owner_account", "viewed_revision"))
            || migrated && !columns.containsAll(List.of("viewed_by", "viewed_at", "responsibility_version"))) {
            throw new IllegalStateException("Incomplete delivery_task schema");
        }
    }
}
