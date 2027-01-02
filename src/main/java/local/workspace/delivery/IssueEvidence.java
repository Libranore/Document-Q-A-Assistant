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

    record Version(int iid,String object,String revision,Instant updated,String title,String body) {}

    Version current(RepositorySync.Access access,int iid) {
        if(iid<1) return null;
        return version(git.optional(access.token(),GitLab.project(access.repository())+"/issues/"+iid),iid);
    }
    private Version version(com.fasterxml.jackson.databind.JsonNode issue,int iid) {
        if(issue.path("iid").asInt()!=iid || !issue.hasNonNull("updated_at")) return null;
        String title=issue.path("title").asText(),body=issue.path("description").asText("");
        return new Version(iid,issue.path("id").asText(Integer.toString(iid)),EvidenceSearch.digest(title+"\n"+body),
            Instant.parse(issue.get("updated_at").asText()),title,body);
    }
    private List<Integer> numbers(RepositorySync.Access access) {
        return git.optionalList(access.token(),GitLab.project(access.repository())+"/issues?scope=all")
            .stream().map(n->n.path("iid").asInt()).distinct().toList();
    }
    List<Version> load(RepositorySync.Access access,List<com.fasterxml.jackson.databind.JsonNode> details) {
        var versions=new ArrayList<Version>();
        for(int iid:numbers(access)) {
            if(iid<1) continue;
            var issue=git.optional(access.token(),GitLab.project(access.repository())+"/issues/"+iid);
            var found=version(issue,iid);
            if(found!=null) {
                details.add(issue);
                versions.add(found);
            }
        }
        return versions;
    }
    private String archiveKey(RepositorySync.Access access) {
        return access.referenceId()==null?access.repository():"gitlab:"+access.referenceId();
    }
    void archive(String project,String account,RepositorySync.Access access,Version v) {
        data.db.update("""
            insert into delivery_issue_version(project,account,repository,iid,object_id,revision,occurred,title,body)
            values(?,?,?,?,?,?,?,?,?) on conflict do nothing
            """,project,account,archiveKey(access),v.iid,v.object,v.revision,Timestamp.from(v.updated),v.title,v.body);
    }
    List<Document> readable(String project,String account,RepositorySync.Access access,Instant cutoff,Reference pinned,List<Document> merges) {
        var numbers=pinned==null?numbers(access):List.of(pinned.sourceNumber());
        var result=new ArrayList<Document>();
        for(int iid:numbers) {
            var versionNow=current(access,iid);
            if(versionNow==null) continue;
            archive(project,account,access,versionNow);
            var args=new ArrayList<Object>(List.of(project,account,archiveKey(access),iid,versionNow.object,Timestamp.from(cutoff)));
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
                    var ref=Reference.issue(access.repository(),access.referenceId(),iid,r.getString(1),"#"+iid+" "+r.getString(3),r.getTimestamp(2).toInstant());
                    return new Document(ref,r.getString(4).isBlank()?r.getString(3):r.getString(4),List.of(),url,url,context);
                },args.toArray()));
        }
        return result;
    }
}
