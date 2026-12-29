package db.migration;

import java.sql.*;
import org.flywaydb.core.api.migration.BaseJavaMigration;
import org.flywaydb.core.api.migration.Context;

/** Preserve the V6 job, outbox, consumption and target identities through the scope expansion. */
public class V12__dynamic_brief extends BaseJavaMigration {
    @Override public Integer getChecksum() { return 1; }

    @Override public void migrate(Context context) throws SQLException {
        var connection=context.getConnection();
        try(var sql=connection.createStatement()) {
            expand(connection,sql,"brief_job","UNIQUE","account,space_id,period,topic,generation");
            expand(connection,sql,"brief_target","PRIMARY KEY","account,space_id,period,topic");
            sql.execute("alter table brief_target add column watch_until bigint not null default 0");
            sql.execute("alter table brief_target add column check_after bigint not null default 0");
            sql.execute("create index brief_due on brief_target(check_after,watch_until)");
        }
    }

    // V6 used unnamed constraints. H2 and PostgreSQL generate different constraint names.
    private void expand(Connection connection,Statement sql,String table,String type,String columns) throws SQLException {
        String old;
        try(var find=connection.prepareStatement("""
            select constraint_name from information_schema.table_constraints
            where table_schema=current_schema and lower(table_name)=? and constraint_type=?
            """)) {
            find.setString(1,table);
            find.setString(2,type);
            try(var rows=find.executeQuery()) {
                if(!rows.next()) throw new SQLException("Missing V6 constraint on "+table);
                old=sql.enquoteIdentifier(rows.getString(1),true);
                if(rows.next()) throw new SQLException("Ambiguous V6 constraint on "+table);
            }
        }
        String alter="alter table "+table;
        sql.execute(alter+" add column space_id varchar(36) default 'personal' not null");
        sql.execute(alter+" add column topic varchar(12) default 'summary' not null");
        sql.execute(alter+" drop constraint "+old);
        sql.execute(alter+" add "+type+" ("+columns+")");
    }
}
