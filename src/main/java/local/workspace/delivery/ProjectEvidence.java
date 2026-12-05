package local.workspace.delivery;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.regex.Pattern;
import java.time.Instant;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;
import static local.workspace.delivery.ApprovalHistory.*;
import static org.springframework.http.HttpStatus.*;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class ProjectEvidence {
    record Scope(String branch,Integer mr,Integer issue,String business) {
        static final Scope ALL=new Scope("",null,null,"");
        String label() {
            var parts=new ArrayList<String>();
            if(branch!=null && !branch.isBlank()) parts.add("分支 "+branch);
            if(mr!=null) parts.add("MR !"+mr);
            if(issue!=null) parts.add("票据 #"+issue);
            if(business!=null && !business.isBlank()) parts.add("小业务 "+business);
            return parts.isEmpty()?"整个项目":String.join(" · ",parts);
        }
        boolean accepts(Document doc) {
            var context=doc.context();
            return (branch==null || branch.isBlank() || branch.equals(context.branch()) || branch.equals(context.target()))
                && (mr==null || (!local(doc.ref()) && !ticket(doc.ref()) && mr==doc.ref().mr()))
                && (issue==null || context.issues().contains(issue))
                && (business==null || business.isBlank() || context.modules().contains(business));
        }
    }
    record Business(String module,String name,boolean excluded) {}
    record Sources(List<Document> documents,boolean online) {
        String visibility() {return online?"个人手册、项目共享文档及本人可读 GitLab 资料":"个人手册和项目共享文档（GitLab 未连接或不可读）";}
    }
    private final ProjectLibrary library;
    private final ApprovalHistory history;
    private final RepositorySync sync;
    private final PrivateProjects projects;
    ProjectEvidence(ProjectLibrary library,ApprovalHistory history,RepositorySync sync,PrivateProjects projects) {
        this.library=library; this.history=history; this.sync=sync; this.projects=projects;
    }
    static boolean local(Reference ref) {return ref.repository().equals("shared") || ref.repository().equals("personal");}
    static boolean ticket(Reference ref) {return ref.mr()<0;}
    Sources sources(String project,String account,Instant at,Reference pinned) {
        projects.require(project,account);
        var docs=new ArrayList<Document>();
        if(pinned==null || pinned.repository().equals("shared")) docs.addAll(library.readable(project,at,pinned));
        if(pinned==null || pinned.repository().equals("personal")) docs.addAll(library.personal(account,at,pinned));
        if(pinned!=null && local(pinned)) return new Sources(docs,false);
        var access=sync.access(project,account);
        if(access==null || !sync.status(project,account).connected()) return new Sources(docs,false);
        String root=GitLab.project(access.repository());
        try {
            if(sync.git.optional(access.token(),root).isNull()) {sync.unavailable(project,account,access);return new Sources(docs,false);}
            var remote=new ArrayList<Document>();
            if(pinned==null || !ticket(pinned)) remote.addAll(history.documents(project,account,at,pinned==null?null:pinned.path()));
            if(pinned==null || ticket(pinned)) {
                var issues=pinned==null?sync.git.optionalList(access.token(),root+"/issues?scope=all"):
                    List.of(sync.git.optional(access.token(),root+"/issues/"+(-pinned.mr())));
                for(var issue:issues) {
                    if(issue.isNull() || !issue.hasNonNull("updated_at")) continue;
                    int iid=issue.path("iid").asInt();
                    Instant updated=Instant.parse(issue.get("updated_at").asText());
                    if(iid<1 || updated.isAfter(at)) continue;
                    String title=issue.path("title").asText(),body=issue.path("description").asText("");
                    var ref=new Reference(access.repository(),-iid,EvidenceSearch.digest(title+"\n"+body),"#"+iid+" "+title,"issue-"+iid,updated);
                    var modules=new TreeSet<String>();
                    for(var doc:remote) if(doc.context().issues().contains(iid)) modules.addAll(doc.context().modules());
                    String url=sync.git.host+"/"+access.repository()+"/-/issues/"+iid;
                    remote.add(new Document(ref,body.isBlank()?title:body,List.of(),url,url,new Context("","",List.of(iid),List.copyOf(modules))));
                }
            }
            var current=sync.access(project,account);
            if(current==null || !current.token().equals(access.token()) || !current.repository().equals(access.repository())) return new Sources(docs,false);
            docs.addAll(remote);
            return new Sources(docs,true);
        } catch(ResponseStatusException e) {
            if(e.getStatusCode()==NOT_FOUND) throw e;
            sync.unavailable(project,account,access);
            return new Sources(docs,false);
        }
    }
    List<Business> businesses(String project,String account,Sources sources) {
        var modules=new TreeSet<String>();
        for(var doc:sources.documents) modules.addAll(doc.context().modules());
        var access=sync.access(project,account);
        if(sources.online && access!=null) {
            try {
                for(JsonNode entry:sync.git.optionalList(access.token(),GitLab.project(access.repository())+"/repository/tree"))
                    if("tree".equals(entry.path("type").asText())) modules.add(entry.path("name").asText());
            } catch(ResponseStatusException e) {return List.of();}
        }
        var edits=overrides(project);
        return modules.stream().map(m->edits.getOrDefault(m,new Business(m,m,false))).toList();
    }
    Map<String,Business> overrides(String project) {
        var entries=library.data.db.query("select module,name,excluded from delivery_business where project=?",
            (r,i)->new Business(r.getString(1),r.getString(2),r.getBoolean(3)),project);
        var result=new HashMap<String,Business>();entries.forEach(b->result.put(b.module,b));return result;
    }
    List<Document> scoped(String project,Sources sources,Scope scope) {
        var edits=overrides(project);
        var candidates=new TreeSet<String>();
        for(var doc:sources.documents) candidates.addAll(doc.context().modules());
        return sources.documents.stream().map(doc->{
            var c=doc.context();
            boolean singleRule=doc.text().lines().filter(l->!l.isBlank() && !l.startsWith("#") && !l.contains("生效")).limit(2).count()==1;
            var ranges=new ArrayList<BusinessRange>();
            var allNames=new TreeSet<String>();
            var lines=Pattern.compile("[^\\r\\n]+").matcher(doc.text());
            var headings=new TreeMap<Integer,String>();
            while(lines.find()) {
                String line=lines.group().strip();
                if(line.isEmpty()) continue;
                if(line.startsWith("#")) {
                    int level=0;while(level<line.length() && line.charAt(level)=='#') level++;
                    headings.tailMap(level).clear();headings.put(level,line);continue;
                }
                var related=new TreeSet<String>();
                String content=EvidenceSearch.normalize(String.join(" ",headings.values())+" "+line);
                if(!content.matches("(?s).*(项目通用|全项目|所有模块|范围未明|未说明适用).*")) {
                    for(String module:candidates) {
                        var rule=edits.getOrDefault(module,new Business(module,module,false));
                        String stem=module.replaceFirst("s$","");
                        if(!rule.excluded && (content.contains(EvidenceSearch.normalize(stem)) || content.contains(rule.name)))
                            related.add(rule.name);
                    }
                    if(related.isEmpty() || singleRule)
                        for(String module:c.modules()) {
                            var rule=edits.getOrDefault(module,new Business(module,module,false));
                            if(!rule.excluded) related.add(rule.name);
                        }
                }
                ranges.add(new BusinessRange(lines.start(),lines.end(),List.copyOf(related)));
                allNames.addAll(related);
            }
            return new Document(doc.ref(),doc.text(),doc.reviews(),doc.fileUrl(),doc.mrUrl(),
                new Context(c.branch(),c.target(),c.issues(),List.copyOf(allNames),ranges,scope.business));
        }).filter(scope::accepts).toList();
    }
    void edit(String project,String account,Business edit) {
        projects.owner(project,account);
        if(edit.module==null || edit.name==null || edit.name.isBlank() || edit.name.length()>120) throw new ResponseStatusException(BAD_REQUEST);
        if(businesses(project,account,sources(project,account,Instant.now(),null)).stream().noneMatch(b->b.module.equals(edit.module))) throw new ResponseStatusException(NOT_FOUND);
        library.data.tx.executeWithoutResult(tx->{
            library.data.db.queryForObject("select id from delivery_project where id=? for update",String.class,project);
            library.data.db.update("delete from delivery_business where project=? and module=?",project,edit.module);
            library.data.db.update("insert into delivery_business values(?,?,?,?)",project,edit.module,edit.name.strip(),edit.excluded);
        });
    }
}
