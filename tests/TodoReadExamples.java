package local.workspace.delivery;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.concurrent.atomic.AtomicInteger;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

public class TodoReadExamples {
    public static void main(String[] args) throws Exception {
        var remote=HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
        var rotations=new AtomicInteger();
        var reads=new AtomicInteger();
        remote.createContext("/",http->{
            boolean refresh=http.getRequestURI().getPath().equals("/oauth/token");
            int status=200;
            if(refresh) {
                if(rotations.incrementAndGet()>1) status=400;
                try {Thread.sleep(1600);} catch(InterruptedException ex) {Thread.currentThread().interrupt();}
            } else reads.incrementAndGet();
            String json=refresh
                ?"{\"access_token\":\"renewed\",\"token_type\":\"Bearer\",\"scope\":\"read_api\",\"expires_in\":3600}"
                :"{\"id\":77,\"username\":\"fixture\"}";
            byte[] payload=json.getBytes(StandardCharsets.UTF_8);
            http.sendResponseHeaders(status,payload.length);
            try(var out=http.getResponseBody()) {out.write(payload);}
        });
        remote.start();
        try {
            var json=new ObjectMapper();
            var git=new GitLab(json,"http://127.0.0.1:"+remote.getAddress().getPort(),5000);
            var settings=new OAuthSettings(git,"fixture","","http://127.0.0.1/api/gitlab/callback");
            var tokens=new MemberTokens(Base64.getEncoder().encodeToString(new byte[32]));
            String url="jdbc:h2:mem:todos;MODE=PostgreSQL;DB_CLOSE_DELAY=-1";
            var db=new DriverManagerDataSource(url);
            new org.springframework.jdbc.datasource.init.ResourceDatabasePopulator(
                new org.springframework.core.io.ClassPathResource("schema.sql"),
                new org.springframework.core.io.ClassPathResource("delivery/personal.sql")).execute(db);
            var data=new DeliveryDatabase(url,db,json);
            var auth=new PersonalAuthorization(data,tokens,settings,git);
            String scope=settings.scope("reader");
            data.db.update("insert into delivery_account(account,salt,password_hash) values('reader','fixture','fixture')");
            data.db.update("""
                insert into delivery_gitlab_binding(account,instance,user_id,username,credential,refresh_credential,expires_at)
                values('reader',?,77,'fixture',?,?,4102444800)
                """,git.host,tokens.seal(scope,"old"),tokens.seal(scope+"/refresh","once"));
            var original=auth.current("reader");
            data.db.update("update delivery_gitlab_binding set expires_at=1 where account='reader'");
            try(var batch=git.beginTodos()) {
                try {auth.current("reader");} catch(GitLab.BudgetExceeded expected) {}
                try {original.lease().invalidate();} catch(GitLab.BudgetExceeded expected) {}
            }
            if(rotations.get()!=0) throw new AssertionError("list consumed a one-use grant: "+rotations);
            var renewed=auth.current("reader");
            if(renewed==null || !renewed.value().equals("renewed") || rotations.get()!=1)
                throw new AssertionError("normal renewal lost");
            reads.set(0);
            try(var batch=git.beginTodos()) {
                for(int i=0;i<129;i++) git.get(renewed,"/source/"+i);
                throw new AssertionError("no limit on distinct reads");
            } catch(GitLab.BudgetExceeded expected) {
                if(reads.get()>128 || reads.get()==0) throw new AssertionError("unexpected requests "+reads);
            }
            int before=reads.get();
            git.get(renewed,"/source/0");
            if(reads.get()!=before+1) throw new AssertionError("cache escaped the list");
            System.out.println("rotations="+rotations+" boundedReads="+before);
        } finally {remote.stop(0);}
    }
}
