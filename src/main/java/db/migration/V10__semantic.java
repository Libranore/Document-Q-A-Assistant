package db.migration;

import org.flywaydb.core.api.migration.BaseJavaMigration;
import org.flywaydb.core.api.migration.Context;

/** The H2 compatibility path deliberately has no vector table or simulated vector operator. */
public class V10__semantic extends BaseJavaMigration {
    @Override public Integer getChecksum() { return 1; }

    @Override public void migrate(Context context) throws Exception {
        var connection=context.getConnection();
        if(!"PostgreSQL".equals(connection.getMetaData().getDatabaseProductName())) return;
        try(var sql=connection.createStatement()) {
            sql.execute("""
                create table semantic_build (
                    space_id varchar(128) not null,
                    event_id varchar(80) not null references keyword_outbox(event_id) on delete cascade,
                    body_digest varchar(64) not null,
                    complete boolean not null,
                    primary key(space_id,event_id)
                )
                """);
            sql.execute("""
                create table semantic_chunk (
                    space_id varchar(128) not null,
                    event_id varchar(80) not null,
                    begin_at integer not null check(begin_at>=0),
                    end_at integer not null check(end_at>begin_at),
                    embedding vector not null,
                    foreign key(space_id,event_id) references semantic_build on delete cascade,
                    primary key(space_id,event_id,begin_at)
                )
                """);
        }
    }
}
