package local.workspace.delivery;

import java.sql.*;
import java.util.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class LegacyImport {
    private final DeliveryDatabase target;
    private final String url,user,password;
    private final boolean required;
    LegacyImport(DeliveryDatabase target,@Value("${delivery.legacy-url}") String url,
                 @Value("${delivery.legacy-user}") String user,@Value("${delivery.legacy-password}") String password,
                 @Value("${delivery.legacy-required:false}") boolean required) {
        this.required=required;
        this.target=target; this.url=url; this.user=user; this.password=password;
    }

    // Called inside the account creation transaction. Rollback releases both the account and the claim.
    void claim(String owner) {
        String claimed=target.db.queryForObject("select owner from workspace_import where singleton=1 for update",String.class);
        if(claimed!=null) return;
        if(!url.startsWith("jdbc:h2:")) throw new IllegalStateException("Expected a v2 H2 source");
        Map<String,Integer> counts=new LinkedHashMap<>();
        try(Connection source=DriverManager.getConnection(url+";IFEXISTS=TRUE"+(url.startsWith("jdbc:h2:file:")?";ACCESS_MODE_DATA=r":""),user,password)) {
            source.setTransactionIsolation(Connection.TRANSACTION_REPEATABLE_READ);
            source.setAutoCommit(false);
            copy(source,"project_manual","id,filename,received_at",owner,"",counts);
            copy(source,"manual_version","id,project_id,version_number,filename,source_text,status,archived,received_at",null,"",counts);
            copy(source,"passage","version_id,position,body",null,"",counts);
            copy(source,"conversation","id,busy",owner,"",counts);
            copy(source,"conversation_turn","id,conversation_id,question,events,status",null," order by turn_order",counts);
            source.rollback();
        } catch(SQLException e) {
            // H2 reports this specific code for a missing database opened with IFEXISTS.
            if(e.getErrorCode()!=90146) throw new IllegalStateException("Unable to import v2 workspace",e);
            if(required) throw new org.springframework.web.server.ResponseStatusException(
                org.springframework.http.HttpStatus.SERVICE_UNAVAILABLE,"找不到指定的旧工作区，请检查迁移路径");
        }
        target.db.update("update workspace_import set owner=?,counts=? where singleton=1",owner,counts.toString());
    }
    private void copy(Connection source,String table,String columns,String owner,String order,Map<String,Integer> counts) throws SQLException {
        int expected;
        try(var check=source.createStatement();var count=check.executeQuery("select count(*) from "+table)) {
            count.next(); expected=count.getInt(1);
        }
        int copied=0;
        var names=columns.split(",");
        String fields=columns+(owner==null?"":",owner");
        var insert="insert into "+table+"("+fields+") values("+String.join(",",Collections.nCopies(fields.split(",").length,"?"))+")";
        try(var statement=source.createStatement();var rows=statement.executeQuery("select "+columns+" from "+table+order)) {
            while(rows.next()) {
                var values=new ArrayList<Object>();
                for(int i=0;i<names.length;i++) {
                    Object value=rows.getObject(i+1);
                    if(value instanceof Clob) value=rows.getString(i+1);
                    if(names[i].equals("busy")) value=false;
                    if(names[i].equals("status") && "RUNNING".equals(value)) value="INTERRUPTED";
                    values.add(value);
                }
                if(owner!=null) values.add(owner);
                copied+=target.db.update(insert,values.toArray());
            }
        }
        if(copied!=expected) throw new IllegalStateException("Import count mismatch in "+table);
        counts.put(table,copied);
    }
}
