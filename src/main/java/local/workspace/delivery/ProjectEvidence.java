package local.workspace.delivery;

import local.workspace.ManualMarkdown;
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
    record Page(UUID document,int version) {}
    record Scope(String branch,Integer mr,Integer issue,String business,Long repositoryId,String path,List<Page> pages) {
        Scope {
            if(pages==null) pages=List.of();
            if(pages.size()>2 || pages.stream().anyMatch(p->p==null || p.document()==null || p.version()<1))
                throw new ResponseStatusException(BAD_REQUEST);
            pages=List.copyOf(new LinkedHashSet<>(pages));
        }
        Scope(String branch,Integer mr,Integer issue,String business,Long repositoryId,String path) {
            this(branch,mr,issue,business,repositoryId,path,List.of());
        }
        Scope(String branch,Integer mr,Integer issue,String business) {this(branch,mr,issue,business,null,null);}
        Scope in(long id) {return new Scope(branch,mr,issue,business,id,path);}
        static final Scope ALL=new Scope("",null,null,"");
        String label() {
            var parts=new ArrayList<String>();
            if(branch!=null && !branch.isBlank()) parts.add("分支 "+branch);
            if(path!=null) parts.add(path);
            for(var page:pages) parts.add("项目文档 V"+page.version());
            if(mr!=null) parts.add("MR !"+mr);
            if(issue!=null) parts.add("票据 #"+issue);
            if(business!=null && !business.isBlank()) parts.add("小业务 "+business);
            return parts.isEmpty()?"整个项目":String.join(" · ",parts);
        }
        boolean accepts(Document doc) {
            var context=doc.context();
            return (path==null || doc.ref().path().equals(path) || doc.ref().path().endsWith("/"+path))
                && (branch==null || branch.isBlank() || branch.equals(context.branch()) || branch.equals(context.target()))
                && (mr==null || (!local(doc.ref()) && !ticket(doc.ref()) && mr==doc.ref().mr()))
                && (issue==null || context.issues().contains(issue))
                && (business==null || business.isBlank() || context.modules().contains(business));
        }
    }
    record Evidence(Document document,List<Document> history) {}
    static Document slice(Document doc,Reference ref) {
        if(ref.note()!=null) {
            var event=doc.reviews().stream().filter(r->r.note().equals(ref.note())).findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
            return new Document(ref,event.rules(),List.of(event),doc.mrUrl()+"#note_"+event.note(),doc.mrUrl(),doc.context());
        }
        if(ref.start()==null || ref.end()==null) return doc;
        if(ref.start()<0 || ref.end()<=ref.start() || ref.end()>doc.text().length()) throw new ResponseStatusException(NOT_FOUND);
        String heading=ManualMarkdown.evidenceLines(doc.text()).stream().filter(line->line.start()<=ref.start() && line.end()>ref.start())
            .map(ManualMarkdown.EvidenceLine::heading).findFirst().orElse("");
        return new Document(ref,doc.text().substring(ref.start(),ref.end()),doc.reviews(),doc.fileUrl(),doc.mrUrl(),
            doc.context().passage(ref.start()),heading);
    }
    record Business(String module,String name,boolean excluded) {}
    record Sources(List<Document> documents,boolean online,List<String> roots,Map<String,Long> repositories,boolean partial) {
        Sources(List<Document> documents,boolean online,List<String> roots) {this(documents,online,roots,Map.of(),false);}
        Sources(List<Document> documents,boolean online) { this(documents,online,List.of()); }
        String visibility() {return online?"个人手册、项目共享文档及本人可读 GitLab 资料":"个人手册和项目共享文档（GitLab 未连接或不可读）";}
    }
    private final ProjectLibrary library;
    private final ApprovalHistory history;
    private final RepositorySync sync;
    private final PrivateProjects projects;
    private final IssueEvidence issues;
    ProjectEvidence(ProjectLibrary library,ApprovalHistory history,RepositorySync sync,PrivateProjects projects,IssueEvidence issues) {
        this.library=library; this.history=history; this.sync=sync; this.projects=projects; this.issues=issues;
    }
    static boolean local(Reference ref) {return ref.kind()==SourceKind.SHARED || ref.kind()==SourceKind.PERSONAL;}
    static boolean ticket(Reference ref) {return ref.kind()==SourceKind.ISSUE;}
    record Selection(boolean local,Set<Long> ids) {
        static final Selection ALL=new Selection(true,null);
        boolean includes(long id) {return ids==null || ids.contains(id);}
        static Selection parse(Set<String> values) {
            if(values==null || values.isEmpty()) return ALL;
            var numbers=new LinkedHashSet<Long>();
            for(var value:values) {
                if(value.equals("local")) continue;
                try {
                    long number=Long.parseLong(value);
                    if(number<=0) throw new ResponseStatusException(BAD_REQUEST);
                    numbers.add(number);
                } catch(NumberFormatException e) {throw new ResponseStatusException(BAD_REQUEST);}
            }
            return new Selection(values.contains("local"),numbers);
        }
    }
    Sources questionSources(String project,String account,Instant at,Scope scope) {
        if(scope!=null && !scope.pages().isEmpty()) {
            projects.require(project,account);
            var docs=new ArrayList<Document>();
            for(var page:scope.pages()) {
                var ref=Reference.manual(SourceKind.SHARED,page.document().toString(),page.version(),"",null);
                var versions=library.readable(project,at,ref);
                if(versions.size()!=1) throw new ResponseStatusException(NOT_FOUND);
                docs.add(versions.get(0));
            }
            return new Sources(docs,false);
        }
        if(scope==null || scope.repositoryId==null) return sources(project,account,at,null,Selection.ALL);
        if(scope.repositoryId==0) return sources(project,account,at,null,new Selection(true,Set.of()));
        return sources(project,account,at,null,new Selection(false,Set.of(scope.repositoryId)));
    }
    Sources sources(String project,String account,Instant at,Reference pinned) {
        return sources(project,account,at,pinned,Selection.ALL);
    }
    Sources searchable(String project,String account) {
        return sources(project,account,Instant.now(),null,Selection.ALL);
    }
    Sources sources(String project,String account,Instant at,Reference pinned,Selection selection) {
        return sources(project,account,at,pinned,selection,ReadMode.STANDARD);
    }
    // A workbench review reads project material only. Rechecking access must not initiate reconciliation.
    private String connectionGeneration(String project,String account) {
        return library.data.db.queryForList("""
            select generation from delivery_connection where project=? and account=? and paused=false
            """,String.class,project,account).stream().findFirst().orElse(null);
    }
    private enum ReadMode { STANDARD, CURRENT, HISTORICAL }
    Sources decisionSources(String project,String account,String asOf) {
        var now=Instant.now();
        var at=ProjectQuestions.cutoff(asOf);
        return sources(project,account,at,null,Selection.ALL,at.isBefore(now)?ReadMode.HISTORICAL:ReadMode.CURRENT);
    }
    private Sources sources(String project,String account,Instant at,Reference pinned,Selection selection,ReadMode mode) {
        boolean review=mode!=ReadMode.STANDARD;
        boolean incomplete=false;
        String generation=null;
        var verified=new HashMap<Long,RepositorySync.Access>();
        projects.require(project,account);
        boolean includeLocal=selection.local;
        var docs=new ArrayList<Document>();
        if(includeLocal && (pinned==null || pinned.repository().equals("shared"))) docs.addAll(library.readable(project,at,pinned));
        if(!review && includeLocal && (pinned==null || pinned.repository().equals("personal"))) docs.addAll(library.personal(account,at,pinned));
        if(selection.ids!=null && selection.ids.isEmpty() || pinned!=null && local(pinned)) return new Sources(docs,false);
        var roots=new TreeSet<String>();
        var readable=new LinkedHashMap<String,Long>();
        var associated=review?sync.repositories(project):sync.associated(project,account);
        for(long number:associated) {
            if(!selection.includes(number)) continue;
            RepositorySync.Access access=null;
            try {
                access=review?sync.verified(project,account,number):sync.access(project,account,number);
                if(access==null) continue;
                if(!access.healthy()) { incomplete=true; continue; }
                if(review && generation==null) generation=connectionGeneration(project,account);
                if(pinned!=null && !pinned.repository().isEmpty() &&
                    (pinned.repositoryId()!=null?pinned.repositoryId()!=number:!pinned.repository().equals(access.repository()))) continue;
                String root=GitLab.project(access.repository());
                var remote=new ArrayList<Document>();
                if(pinned==null || !ticket(pinned)) remote.addAll(history.documents(project,account,at,pinned==null?null:pinned.path(),access,mode==ReadMode.CURRENT));
                if(pinned==null || ticket(pinned)) remote.addAll(issues.readable(project,account,access,at,pinned,remote));
                var modules=review?List.<String>of():sync.git.optionalList(access.token(),root+"/repository/tree").stream()
                    .filter(entry->"tree".equals(entry.path("type").asText())).map(entry->entry.path("name").asText()).toList();
                var current=sync.verified(project,account,number);
                if(current==null || !current.healthy() || !current.token().equals(access.token())) continue;
                if(review) verified.put(number,current);
                docs.addAll(remote);
                roots.addAll(modules);
                readable.put(access.repository(),number);
            } catch(ResponseStatusException e) {
                if(e.getStatusCode()==NOT_FOUND) throw e;
                if(e.getStatusCode().is5xxServerError()) incomplete=true;
                if(access!=null) sync.unavailable(project,account,access);
            }
        }
        if(review) {
            // An earlier repository may have been detached while a later one was being read.
            for(var entry:verified.entrySet()) {
                var original=entry.getValue();
                try {
                    var current=sync.verified(project,account,entry.getKey());
                    if(current!=null && current.healthy() && current.token().equals(original.token()) &&
                        current.repository().equals(original.repository())) continue;
                    if(current!=null) incomplete=true;
                } catch(ResponseStatusException e) {
                    if(e.getStatusCode()==NOT_FOUND) throw e;
                    incomplete=true;
                }
                readable.remove(original.repository());
            }
            var attached=sync.repositories(project);
            readable.values().removeIf(number->!attached.contains(number));
            if(generation==null || !generation.equals(connectionGeneration(project,account))) readable.clear();
            docs.removeIf(doc->!local(doc.ref()) && !readable.containsKey(doc.ref().repository()));
            // Derive the filter from visible versions at the requested time, not the current repository tree.
            roots.clear();
        }
        int expected=selection.ids==null?associated.size():selection.ids.size();
        return new Sources(docs,!readable.isEmpty(),List.copyOf(roots),readable,review?incomplete:readable.size()<expected);
    }
    List<Business> businesses(String project,Sources sources) {
        var modules=new TreeSet<String>(sources.roots);
        for(var doc:sources.documents) modules.addAll(doc.context().modules());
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
        var candidates=new TreeSet<String>(sources.roots);
        for(var doc:sources.documents) candidates.addAll(doc.context().modules());
        return sources.documents.stream().map(doc->{
            var c=doc.context();
            boolean singleRule=doc.text().lines().filter(l->!l.isBlank() && !l.startsWith("#") && !l.contains("生效")).limit(2).count()==1;
            var ranges=new ArrayList<BusinessRange>();
            var allNames=new TreeSet<String>();
            for(var segment:ManualMarkdown.evidenceLines(doc.text())) {
                var related=new TreeSet<String>();
                String content=EvidenceSearch.normalize(segment.heading()+" "+segment.text());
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
                ranges.add(new BusinessRange(segment.start(),segment.end(),List.copyOf(related)));
                allNames.addAll(related);
            }
            return new Document(doc.ref(),doc.text(),doc.reviews(),doc.fileUrl(),doc.mrUrl(),
                new Context(c.branch(),c.target(),c.issues(),List.copyOf(allNames),ranges,scope.business));
        }).filter(scope::accepts).toList();
    }
    void edit(String project,String account,Business edit) {
        projects.owner(project,account);
        if(edit.module==null || edit.name==null || edit.name.isBlank() || edit.name.length()>120) throw new ResponseStatusException(BAD_REQUEST);
        if(businesses(project,searchable(project,account)).stream().noneMatch(b->b.module.equals(edit.module))) throw new ResponseStatusException(NOT_FOUND);
        library.data.tx.executeWithoutResult(tx->{
            library.data.db.queryForObject("select id from delivery_project where id=? for update",String.class,project);
            library.data.db.update("delete from delivery_business where project=? and module=?",project,edit.module);
            library.data.db.update("insert into delivery_business values(?,?,?,?)",project,edit.module,edit.name.strip(),edit.excluded);
        });
    }
}
