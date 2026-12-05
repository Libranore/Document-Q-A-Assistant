package local.workspace.delivery;

import java.sql.Timestamp;
import java.time.Instant;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import static local.workspace.delivery.ApprovalHistory.*;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class IssueEvidence {
    private final DeliveryDatabase data;
    private final GitLab git;
    IssueEvidence(DeliveryDatabase data,GitLab git) {this.data=data;this.git=git;}

    List<Document> readable(String project,String account,RepositorySync.Access access,Instant cutoff,Reference pinned,List<Document> merges) {
        String root=GitLab.project(access.repository())+"/issues";
        var numbers=pinned==null?git.optionalList(access.token(),root+"?scope=all").stream().map(n->n.path("iid").asInt()).toList():
            List.of(pinned.sourceNumber());
        var result=new ArrayList<Document>();
        for(int iid:numbers) {
            // Verify the current object before reading any archived text or title.
            var current=git.optional(access.token(),root+"/"+iid);
            if(iid<1 || current.path("iid").asInt()!=iid || !current.hasNonNull("updated_at")) continue;
            String object=current.path("id").asText(Integer.toString(iid));
            Instant updated=Instant.parse(current.get("updated_at").asText());
            String title=current.path("title").asText(),body=current.path("description").asText("");
            String revision=EvidenceSearch.digest(title+"\n"+body);
            data.db.update("""
                insert into delivery_issue_version(project,account,repository,iid,object_id,revision,occurred,title,body)
                values(?,?,?,?,?,?,?,?,?) on conflict do nothing
                """,project,account,access.repository(),iid,object,revision,Timestamp.from(updated),title,body);
            var args=new ArrayList<Object>(List.of(project,account,access.repository(),iid,object,Timestamp.from(cutoff)));
            String version="";
            if(pinned!=null) {version=" and revision=?";args.add(pinned.sha());}
            var modules=new TreeSet<String>();
            for(var merge:merges) if(merge.context().issues().contains(iid)) modules.addAll(merge.context().modules());
            var context=new Context("","",List.of(iid),List.copyOf(modules));
            String url=git.host+"/"+access.repository()+"/-/issues/"+iid;
            result.addAll(data.db.query("""
                select revision,occurred,title,body from delivery_issue_version where project=? and account=? and repository=?
                and iid=? and object_id=? and occurred<=?
                """+version+" order by occurred desc limit 1",(r,i)->{
                    var ref=Reference.issue(access.repository(),iid,r.getString(1),"#"+iid+" "+r.getString(3),r.getTimestamp(2).toInstant());
                    return new Document(ref,r.getString(4).isBlank()?r.getString(3):r.getString(4),List.of(),url,url,context);
                },args.toArray()));
        }
        return result;
    }
}
