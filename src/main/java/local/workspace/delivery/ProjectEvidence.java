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
    record Merge(long repositoryId,int mr,String sha) {}
    record Material(UUID document,Integer version,Long repositoryId,Integer mr,String sha) {}
    record Scope(String branch,Integer mr,Integer issue,String business,Long repositoryId,String path,List<Page> pages,
                 String mode,List<Merge> merges,List<Material> references) {
        Scope(String branch,Integer mr,Integer issue,String business,Long repositoryId,String path,List<Page> pages) {
            this(branch,mr,issue,business,repositoryId,path,pages,null,List.of(),null);
        }
        boolean strict() { return "strict".equals(mode); }
        boolean selected(Reference ref) {
            if(ref.kind()==SourceKind.SHARED)
                return pages.stream().anyMatch(p->p.document().toString().equals(ref.blob()) && p.version()==ref.sourceNumber());
            return merges.stream().anyMatch(m->Objects.equals(m.repositoryId(),ref.repositoryId()) &&
                m.mr()==ref.mr() && m.sha().equals(ref.sha()));
        }
        Scope {
            if(pages==null) pages=List.of();
            if(merges==null) merges=List.of();
            if(references!=null) {
                if(mode==null || references.isEmpty() || references.size()>16 || !pages.isEmpty() || !merges.isEmpty())
                    throw new ResponseStatusException(BAD_REQUEST,"选材为空或参数冲突");
                pages=new ArrayList<>();
                merges=new ArrayList<>();
                for(var ref:references) {
                    if(ref!=null && ref.document()!=null && ref.version()!=null && ref.repositoryId()==null && ref.mr()==null && ref.sha()==null)
                        pages.add(new Page(ref.document(),ref.version()));
                    else if(ref!=null && ref.repositoryId()!=null && ref.mr()!=null && ref.sha()!=null && ref.document()==null && ref.version()==null)
                        merges.add(new Merge(ref.repositoryId(),ref.mr(),ref.sha()));
                    else throw new ResponseStatusException(BAD_REQUEST,"资料标识或版本无效");
                }
                references=null;
            }
            if(mode!=null && !Set.of("strict","prefer").contains(mode)
                    || mode==null && !merges.isEmpty()
                    || mode!=null && (pages.isEmpty() && merges.isEmpty() || repositoryId!=null ||
                        path!=null || mr!=null || issue!=null || branch!=null && !branch.isBlank() || business!=null && !business.isBlank())
                    || merges.size()>8 || merges.stream().anyMatch(m->m==null || m.mr()<1 || m.repositoryId()<1 ||
                        m.sha()==null || !m.sha().matches("[a-f0-9]{40}|[a-f0-9]{64}")))
                throw new ResponseStatusException(BAD_REQUEST,"请核对所选资料、版本和限制模式");
            merges=List.copyOf(new LinkedHashSet<>(merges));
            if(pages.size()>(mode==null?2:8) || pages.stream().anyMatch(p->p==null || p.document()==null || p.version()<1))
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
            if(mode!=null) parts.add(strict()?"仅使用所选资料":"优先使用所选资料");
            for(var m:merges) parts.add("仓库 "+m.repositoryId()+" !"+m.mr()+" · "+m.sha().substring(0,8));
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
    record Sources(List<Document> documents,boolean online,List<String> roots,Map<String,Long> repositories,boolean partial,Map<Long,String> generations) {
        Sources(List<Document> documents,boolean online,List<String> roots) {this(documents,online,roots,Map.of(),false,Map.of());}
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
    private void recheck(String project,String account,String generation,Map<Long,RepositorySync.Access> checked) {
        for(var entry:checked.entrySet()) {
            var access=sync.verified(project,account,entry.getKey());
            var original=entry.getValue();
            if(access==null || !access.healthy() || !access.repository().equals(original.repository()) ||
                !access.token().equals(original.token()) || !access.generation().equals(original.generation()))
                throw new ResponseStatusException(NOT_FOUND);
        }
        projects.require(project,account);
        if(!checked.isEmpty() && (!sync.repositories(project).containsAll(checked.keySet()) ||
            generation==null || !generation.equals(connectionGeneration(project,account))))
            throw new ResponseStatusException(NOT_FOUND);
    }

    IssueEvidence.Version issueVersion(String project,String account,long repository,int issue,String revision) {
        projects.require(project,account);
        if(revision.length()!=64) throw new ResponseStatusException(BAD_REQUEST);
        String generation=connectionGeneration(project,account);
        var access=sync.verified(project,account,repository);
        if(access==null || !access.healthy()) throw new ResponseStatusException(NOT_FOUND);
        var current=issues.current(access,issue);
        if(current==null || !revision.equals(current.revision())) throw new ResponseStatusException(NOT_FOUND);
        recheck(project,account,generation,Map.of(repository,access));
        return current;
    }

    List<Merge> materials(String project,String account) {
        projects.require(project,account);
        var choices=new LinkedHashSet<Merge>();
        var generation=connectionGeneration(project,account);
        var checked=new HashMap<Long,RepositorySync.Access>();
        for(long id:sync.repositories(project)) {
            var access=sync.verified(project,account,id);
            if(access==null || !access.healthy()) continue;
            checked.put(id,access);
            var options=new LinkedHashSet<Merge>();
            for(var v:sync.history(project,account,access).versions())
                options.add(new Merge(id,v.mr(),v.sha()));
            for(var m:options) if(!history.documents(project,account,Instant.now(),null,access,false,m).isEmpty())
                choices.add(m);
        }
        recheck(project,account,generation,checked);
        return List.copyOf(choices);
    }

    Sources questionSources(String project,String account,Instant at,Scope scope) {
        if(scope!=null && (scope.mode()!=null || !scope.pages().isEmpty())) {
            projects.require(project,account);
            var docs=new ArrayList<Document>();
            for(var page:scope.pages()) {
                var ref=Reference.manual(SourceKind.SHARED,page.document().toString(),page.version(),"",null);
                var versions=library.readable(project,at,ref);
                if(versions.size()!=1) throw new ResponseStatusException(NOT_FOUND);
                docs.add(versions.get(0));
            }
            var repos=new LinkedHashMap<String,Long>();
            var generation=connectionGeneration(project,account);
            var checked=new HashMap<Long,RepositorySync.Access>();
            for(var m:scope.merges()) {
                var access=sync.verified(project,account,m.repositoryId());
                if(access==null || !access.healthy()) throw new ResponseStatusException(NOT_FOUND);
                var versions=history.documents(project,account,at,null,access,false,m);
                var verified=sync.verified(project,account,m.repositoryId());
                if(versions.isEmpty() || verified==null || !verified.healthy() || !verified.token().equals(access.token()))
                    throw new ResponseStatusException(NOT_FOUND);
                checked.put(m.repositoryId(),access);
                repos.put(access.repository(),m.repositoryId());
                docs.addAll(versions);
            }
            if("prefer".equals(scope.mode())) {
                var extra=sources(project,account,at,null,Selection.ALL,ReadMode.HISTORICAL);
                recheck(project,account,generation,checked);
                for(var doc:extra.documents()) if(!scope.selected(doc.ref())) docs.add(doc);
                var revisions=new HashMap<>(extra.generations());
                revisions.putAll(generations(checked));
                repos.putAll(extra.repositories());
                return new Sources(docs,extra.online(),extra.roots(),repos,extra.partial(),Map.copyOf(revisions));
            }
            recheck(project,account,generation,checked);
            return new Sources(docs,false,List.of(),repos,false,generations(checked));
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
    private static Map<Long,String> generations(Map<Long,RepositorySync.Access> access) {
        var result=new HashMap<Long,String>();
        access.forEach((id,source)->result.put(id,source.generation()));
        return Map.copyOf(result);
    }

    // Only carry revision identifiers across retrieval, never GitLab credentials.
    void recheckRanked(String project,String account,Sources sources) {
        if(sources.repositories().isEmpty()) return;
        for(var entry:sources.repositories().entrySet()) {
            var current=sync.verified(project,account,entry.getValue());
            if(current==null || !current.healthy() || !entry.getKey().equals(current.repository())
                || !current.generation().equals(sources.generations().get(entry.getValue())))
                throw new ResponseStatusException(NOT_FOUND);
            recheckDocuments(project,account,current,sources.documents());
        }
        // Detachment can also race a later repository's network check.
        var active=new HashMap<Long,String>();
        library.data.db.query("""
            select s.repository_id,s.generation from delivery_repository_sync s
            join delivery_repository r on r.project=s.project and r.instance=s.instance and r.repository_id=s.repository_id
            where s.project=? and s.account=? and s.instance=? and s.healthy=true and r.attached=true
            """,row->{ active.put(row.getLong(1),row.getString(2)); },project,account,sync.git.host);
        for(long id:sources.repositories().values())
            if(!Objects.equals(active.get(id),sources.generations().get(id))) throw new ResponseStatusException(NOT_FOUND);
    }
    private void recheckDocuments(String project,String account,RepositorySync.Access access,List<Document> documents) {
        var merges=new HashSet<Integer>();
        var reviews=new HashSet<GitLabTimeline.Review>();
        for(var doc:documents) {
            var ref=doc.ref();
            if(local(ref) || !access.repository().equals(ref.repository())) continue;
            QuestionTools.checkDeadline();
            if(ticket(ref)) {
                // Recheck the original object's visibility, including archived versions.
                if(issues.readable(project,account,access,ref.at(),ref,List.of()).stream()
                    .noneMatch(current->ref.sameVersion(current.ref()))) throw new ResponseStatusException(NOT_FOUND);
            } else {
                if(merges.add(ref.mr()) && sync.git.optional(access.token(),GitLab.mr(access.repository(),ref.mr()))
                        .path("iid").asInt()!=ref.mr()) throw new ResponseStatusException(NOT_FOUND);
                var file=sync.git.optional(access.token(),GitLab.file(access.repository(),ref.path(),ref.sha()));
                if(!ref.blob().equals(file.path("blob_id").asText())) throw new ResponseStatusException(NOT_FOUND);
                for(var review:doc.reviews()) if(reviews.add(review)) recheckReview(access,review);
            }
        }
    }
    private void recheckReview(RepositorySync.Access access,GitLabTimeline.Review review) {
        QuestionTools.checkDeadline();
        String path=GitLab.mr(access.repository(),review.mr());
        if(review.note().isEmpty()) {
            path+=review.action().startsWith("rules_")?"/approval_state":"/approvals";
            if(sync.git.optional(access.token(),path).isNull()) throw new ResponseStatusException(NOT_FOUND);
            return;
        }
        var note=sync.git.optional(access.token(),path+"/notes/"+review.note());
        if(note.isNull() || !review.actor().equals(note.path("author").path("username").asText()))
            throw new ResponseStatusException(NOT_FOUND);
        if(Set.of("hold","resume","adoption","discussion","suggestion").contains(review.action())) {
            if(!review.rules().equals(note.path("body").asText())) throw new ResponseStatusException(NOT_FOUND);
        } else if(!note.path("system").asBoolean()) throw new ResponseStatusException(NOT_FOUND);
    }
    private String connectionGeneration(String project,String account) {
        return library.data.db.queryForList("""
            select generation from delivery_connection where project=? and account=? and paused=false
            """,String.class,project,account).stream().findFirst().orElse(null);
    }
    private enum ReadMode { STANDARD, CURRENT, HISTORICAL }
    // A workbench review reads project material only. Rechecking access must not initiate reconciliation.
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
                if(!current.generation().equals(access.generation())) throw new ResponseStatusException(NOT_FOUND);
                verified.put(number,current);
                docs.addAll(remote);
                roots.addAll(modules);
                readable.put(access.repository(),number);
            } catch(ResponseStatusException e) {
                if(e.getStatusCode()==NOT_FOUND || (e.getStatusCode()==GATEWAY_TIMEOUT && QuestionTools.active())) throw e;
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
                    if(e.getStatusCode()==NOT_FOUND || (e.getStatusCode()==GATEWAY_TIMEOUT && QuestionTools.active())) throw e;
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
        return new Sources(docs,!readable.isEmpty(),List.copyOf(roots),readable,review?incomplete:readable.size()<expected,generations(verified));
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
