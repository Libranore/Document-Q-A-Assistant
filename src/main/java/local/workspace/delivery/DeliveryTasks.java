package local.workspace.delivery;

import com.fasterxml.jackson.annotation.JsonIgnore;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonUnwrapped;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.time.Instant;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;
import static local.workspace.delivery.TaskInvestigation.*;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
@RequestMapping("/api/projects/{project}/tasks")
class DeliveryTasks {
    record MergeRequestId(long repositoryId,int mr) {
        boolean matches(JsonNode merge) {
            return merge.path("iid").asInt()==mr && merge.path("target_project_id").asLong(repositoryId)==repositoryId;
        }
    }
    record SelectedMerge(long repositoryId,String repository,int mr) {
        MergeRequestId id() {return new MergeRequestId(repositoryId,mr);}
    }
    record TaskInput(int issue,int mr,String environment,String sha,String configuration,int version,
                     Long issueRepositoryId,List<MergeRequestId> mergeRequests) {
        DraftScope selection(long issueSource,int ticket) {
            if(mergeRequests!=null && mr!=0) throw new ResponseStatusException(BAD_REQUEST);
            var picks=mergeRequests==null ? (mr==0?List.<MergeRequestId>of():List.of(new MergeRequestId(issueSource,mr))) :
                mergeRequests.stream().distinct().toList();
            if(picks.stream().anyMatch(p->p==null || p.repositoryId<=0 || p.mr<=0))
                throw new ResponseStatusException(BAD_REQUEST);
            // Only a single MR in the ticket repository can use the original report engine.
            int single=picks.size()==1 && picks.get(0).repositoryId==issueSource?picks.get(0).mr:0;
            validate(ticket,single,sha);
            return new DraftScope(single,picks);
        }
    }
    record DraftScope(int single,List<MergeRequestId> picks) {}
    record Confirmation(Integer responsibilityVersion,int revision,String sha,List<TestedVersion> versions) {
        // These are identity/version tokens. Never let Jackson coerce fractions or strings.
        static Confirmation parse(JsonNode body) {
            if(body==null || body.isNull()) return null;
            if(!body.isObject()) throw new ResponseStatusException(BAD_REQUEST);
            List<TestedVersion> versions=null;
            if(body.hasNonNull("versions")) {
                if(!body.get("versions").isArray()) throw new ResponseStatusException(BAD_REQUEST);
                versions=new ArrayList<>();
                for(var item:body.get("versions")) {
                    var repo=item.path("repositoryId");
                    if(!repo.isIntegralNumber() || !repo.canConvertToLong()) throw new ResponseStatusException(BAD_REQUEST);
                    versions.add(new TestedVersion(repo.longValue(),integer(item.path("mr")),sha(item)));
                }
            }
            return new Confirmation(body.hasNonNull("responsibilityVersion")?integer(body.get("responsibilityVersion")):null,
                body.hasNonNull("revision")?integer(body.get("revision")):0,sha(body),versions);
        }
        private static int integer(JsonNode value) {
            if(!value.isIntegralNumber() || !value.canConvertToInt()) throw new ResponseStatusException(BAD_REQUEST);
            return value.intValue();
        }
        private static String sha(JsonNode value) {
            if(value.hasNonNull("sha") && !value.get("sha").isTextual()) throw new ResponseStatusException(BAD_REQUEST);
            return value.path("sha").textValue();
        }
        boolean matches(Snapshot latest,int responsibility) {
            if(revision!=latest.revision || !Objects.equals(responsibilityVersion,responsibility)) return false;
            if(latest.versions.isEmpty()) return versions==null && latest.sha.equals(sha);
            return sha==null && TestedVersion.sameSet(versions,new HashSet<>(latest.versions));
        }
    }
    record Transfer(String account) {}
    record Cancellation(String reason) {}
    enum Status { DRAFT, IN_PROGRESS, COMPLETED, CANCELLED }
    record Start(int version) {}
    record Task(String id,Target target,String creator,String owner,boolean completed,Integer draftVersion,String sha,String cancellationReason,
                Long issueRepositoryId,List<MergeRequestId> picks,int responsibilityVersion,Integer viewedRevision,String viewedBy,String viewedAt) {
        Reading reading(String account,boolean visible,Snapshot latest) {
            if(!visible || latest==null || !latest.fullyVisible) return unread();
            boolean read=owner.equals(viewedBy) && viewedAt!=null && Objects.equals(viewedRevision,latest.revision);
            boolean responsible=status()==Status.IN_PROGRESS && owner.equals(account);
            return new Reading(responsibilityVersion,read,responsible && !read,responsible && read && latest.verified);
        }
        Reading unread() {return new Reading(responsibilityVersion,false,false,false);}
        boolean needsMultiReport() {return target.mr()==0 && !picks.isEmpty();}
        Status status() {return state(completed,draftVersion,cancellationReason);}
        boolean canCancel(String account,String projectCreator) {
            return status()==Status.IN_PROGRESS && (owner.equals(account) || projectCreator.equals(account));
        }
        void requireDraft(String account,int version) {
            if(!owner.equals(account)) throw new ResponseStatusException(FORBIDDEN);
            if(status()!=Status.DRAFT || version!=draftVersion) throw new ResponseStatusException(CONFLICT);
        }
    }
    private static Status state(boolean completed,Integer version,String cancellationReason) {
        if(cancellationReason!=null) return Status.CANCELLED;
        return completed?Status.COMPLETED:version==null?Status.IN_PROGRESS:Status.DRAFT;
    }
    record Summary(String id,String creator,String owner,boolean completed,Status status) {}
    record Event(String action,String actor,String assignee,String at,String reason,String from) {}
    record Citation(String url,String quote,String digest) {
        Citation(String url,String quote) {this(url,quote,EvidenceSearch.digest(url+"\n"+quote));}
    }
    record MergeCheck(long repositoryId,String repository,int mr,String sha,String review,String implementation,
                      String test,List<Citation> evidence,List<Citation> discussions,List<Citation> suggestions) {}
    record Row(String scenario,String approval,String implementation,String test,String todo,List<Citation> evidence,List<MergeCheck> merges,
               @JsonInclude(JsonInclude.Include.NON_EMPTY) String integrationTest,
               @JsonInclude(JsonInclude.Include.NON_EMPTY) List<Citation> integration) {
        Row(String scenario,String approval,String implementation,String test,String todo,List<Citation> evidence) {
            this(scenario,approval,implementation,test,todo,evidence,List.of(),"",List.of());
        }
    }
    record Snapshot(int revision,String at,String sha,String environment,String configuration,List<Row> items,List<Citation> release,
                    List<Citation> deployment,boolean verified,@JsonIgnore boolean fullyVisible,
                    @JsonInclude(JsonInclude.Include.NON_EMPTY) List<TestedVersion> versions) {}
    record Reading(int responsibilityVersion,boolean read,boolean canRead,boolean canComplete) {}
    record View(String id,String creator,String owner,boolean completed,@JsonUnwrapped Reading reading,boolean canTransfer,boolean canCancel,
                String versionStatus,List<Event> history,List<Snapshot> snapshots,
                Status status,Target target,Integer draftVersion,String sha,Long issueRepositoryId,List<SelectedMerge> mergeRequests) {
        Snapshot latest() {return snapshots.get(snapshots.size()-1);}
        View afterRead() {
            var marked=new Reading(reading.responsibilityVersion,true,false,latest().verified);
            return new View(id,creator,owner,completed,marked,canTransfer,canCancel,versionStatus,history,snapshots,
                status,target,draftVersion,sha,issueRepositoryId,mergeRequests);
        }
    }
    record Stored(int revision,String at,Report report) {}
    private final DeliveryDatabase data;
    private final RepositorySync sync;
    private final PrivateProjects projects;
    private final TaskInvestigation investigation;
    private final ProjectEvidence evidence;
    private final DeliveryRuns runs;
    DeliveryTasks(DeliveryDatabase data,RepositorySync sync,PrivateProjects projects,TaskInvestigation investigation,ProjectEvidence evidence,DeliveryRuns runs) {
        this.runs=runs;
        this.evidence=evidence;
        this.data=data;this.sync=sync;this.projects=projects;this.investigation=investigation;
    }
    @org.springframework.scheduling.annotation.Scheduled(fixedDelayString="${delivery.task-refresh-ms:120000}",initialDelayString="${delivery.task-refresh-ms:120000}")
    void refreshOpenTasks() {
        refreshOpenTasks(null);
    }
    @org.springframework.context.event.EventListener
    void refreshOpenTasks(RepositorySync.Dirty change) {
        String query="select project,id from delivery_task where completed=false and draft_version is null and cancellation_reason is null";
        var open=data.db.query(change==null?query:query+" and project=? and mr=0",
            (r,i)->List.of(r.getString(1),r.getString(2)),change==null?new Object[0]:new Object[]{change.project()});
        for(var row:open) {
            try {
                runs.execute("scheduled-refresh",null,()->data.tx.execute(tx->{
                    var task=task(row.get(0),row.get(1));
                    if(change!=null && !task.picks.contains(new MergeRequestId(change.repository(),change.mr())) &&
                        !Objects.equals(task.issueRepositoryId,change.repository())) return null;
                    if(task.status()==Status.IN_PROGRESS && member(row.get(0),task.owner)) report(row.get(0),task,task.owner,true,null);
                    return null;
                }));
            } catch(ResponseStatusException ex) {
                // Preserve the last verified revision while the member or GitLab is unavailable.
            }
        }
    }
    record MergeDeployment(TestedVersion version,String repository,List<Source> evidence) {}
    record AnswerRef(String task,int revision,String versionStatus,List<Source> deployments,List<MergeDeployment> merges,
                     String recordedPath) {
        AnswerRef {merges=merges==null?List.of():List.copyOf(merges);}
    }
    private Set<MergeRequestId> matchingMerges(String project,String account,ProjectEvidence.Scope scope) {
        if((scope.branch()==null || scope.branch().isBlank()) && (scope.business()==null || scope.business().isBlank()) &&
                scope.path()==null) return null;
        var sources=evidence.questionSources(project,account,Instant.now(),scope);
        var matches=new HashSet<MergeRequestId>();
        for(var doc:evidence.scoped(project,sources,scope)) {
            Long repository=sources.repositories().get(doc.ref().repository());
            if(repository!=null && doc.ref().mr()>0) matches.add(new MergeRequestId(repository,doc.ref().mr()));
        }
        return matches;
    }
    record ReleaseLookup(List<AnswerRef> refs,boolean partial) {}
    record QuestionScope(java.util.function.Predicate<MergeRequestId> includes,Set<Long> unavailable) {
        boolean test(MergeRequestId pick) {return !unavailable.contains(pick.repositoryId) && includes.test(pick);}
    }
    // Roll back an interrupted refresh before retrying with a strictly smaller set of repositories.
    private class QuestionReads {
        GitLab.SourceUnavailable unavailable;
        void read(String project,String id,java.util.function.BiConsumer<Task,Set<Long>> action) {
            var excluded=new HashSet<Long>();
            while(true) {
                try {
                    data.tx.executeWithoutResult(tx->{
                        var task=task(project,id);
                        if(excluded.isEmpty() || task.needsMultiReport()) action.accept(task,excluded);
                    });
                    return;
                } catch(GitLab.SourceUnavailable failure) {
                    unavailable=failure;
                    if(failure.repositoryId<=0 || !excluded.add(failure.repositoryId)) return;
                }
            }
        }
        boolean partial(boolean empty) {
            if(empty && unavailable!=null) throw unavailable;
            return unavailable!=null;
        }
    }
    ReleaseLookup lookup(String project,String account,ProjectEvidence.Scope scope) {
        var matching=matchingMerges(project,account,scope);
        java.util.function.Predicate<MergeRequestId> includes=merge->
            (scope.repositoryId()==null || scope.repositoryId()==merge.repositoryId()) &&
            (scope.mr()==null || scope.mr()==merge.mr()) && (matching==null || matching.contains(merge));
        var result=new ArrayList<AnswerRef>();
        var ids=data.db.queryForList("select id from delivery_task where project=? and draft_version is null and cancellation_reason is null order by id",String.class,project);
        var reads=new QuestionReads();
        for(String id:ids) reads.read(project,id,(task,excluded)->{
            if(task.status()==Status.CANCELLED || scope.issue()!=null && scope.issue()!=task.target.issue()) return;
            if(scope.issue()!=null && scope.repositoryId()!=null && task.issueRepositoryId!=null &&
                !scope.repositoryId().equals(task.issueRepositoryId)) return;
            if(task.needsMultiReport()) {
                if(task.picks.stream().noneMatch(includes)) return;
            } else {
                var access=sync.verified(project,account,task.issueRepositoryId);
                if(access==null || !includes.test(new MergeRequestId(access.id(),task.target.mr()))) return;
            }
            var view=report(project,task,account,true,null,new QuestionScope(includes,excluded));
            if(view.snapshots.isEmpty() || scope.issue()!=null && view.target==null) return;
            var snapshot=view.snapshots.get(view.snapshots.size()-1);
            if(!task.needsMultiReport()) {
                var access=sync.access(project,account,task.issueRepositoryId);
                if(access!=null)
                    result.add(new AnswerRef(id,snapshot.revision,view.versionStatus,
                        investigation.deployments(view.target,access.token(),snapshot.sha),List.of(),access.repository()));
                return;
            }
            var deployments=new ArrayList<MergeDeployment>();
            for(var version:snapshot.versions) {
                if(!includes.test(new MergeRequestId(version.repositoryId(),version.mr()))) continue;
                var access=sync.verified(project,account,version.repositoryId());
                if(access==null) continue;
                var target=task.target.at(access.repository());
                deployments.add(new MergeDeployment(version,access.repository(),investigation.deployments(target,access.token(),version.sha())));
            }
            if(!deployments.isEmpty()) result.add(new AnswerRef(id,snapshot.revision,view.versionStatus,List.of(),deployments,null));
        });
        return new ReleaseLookup(result,reads.partial(result.isEmpty()));
    }
    record ReleaseAnswer(String text,List<Citation> sources,boolean partial) {}
    ReleaseAnswer answer(String project,String account,List<AnswerRef> refs) {
        var lines=new ArrayList<String>();
        var sources=new LinkedHashSet<Citation>();
        var reads=new QuestionReads();
        for(var ref:refs) reads.read(project,ref.task,(task,excluded)->{
            var selected=new HashSet<MergeRequestId>();
            for(var deployment:ref.merges)
                selected.add(new MergeRequestId(deployment.version.repositoryId(),deployment.version.mr()));
            var view=report(project,task,account,false,null,new QuestionScope(selected::contains,excluded));
            if(view.snapshots.isEmpty()) return;
            for(var s:view.snapshots) if(s.revision==ref.revision) {
                if(task.needsMultiReport()) {
                    appendMultiRelease(project,account,task,view,s,ref,lines,sources);
                    continue;
                }
                var access=sync.access(project,account,task.issueRepositoryId);
                // A deployment can be queried under a later name, even for a frozen report.
                var reader=new Reader(project,account,access,ref.recordedPath==null?task.target.repository():ref.recordedPath);
                var deployments=reader.citations(ref.deployments);
                if(task.status()==Status.CANCELLED) lines.add("已取消 · 以下为取消前的核对记录");
                lines.add(s.environment+" · "+s.sha);
                if(!ref.versionStatus.isEmpty()) lines.add(ref.versionStatus);
                if(!s.release.isEmpty()) lines.add("负责人已同意上线");
                lines.add(deployments.isEmpty()?"实际部署待确认":"已上线");
                sources.addAll(s.release);sources.addAll(deployments);
                for(var item:s.items) {
                    lines.add(item.scenario+" · "+item.implementation+" · "+item.test+" "+item.todo);
                    sources.addAll(item.evidence);
                }
            }
        });
        return new ReleaseAnswer(lines.isEmpty()?"目前没有可核实的交付依据。":String.join("\n",lines),List.copyOf(sources),reads.partial(lines.isEmpty()));
    }
    private void appendMultiRelease(String project,String account,Task task,View view,Snapshot snapshot,AnswerRef ref,
                                    List<String> lines,Set<Citation> sources) {
        var selected=new HashSet<MergeRequestId>();
        var details=new ArrayList<String>();
        var proofs=new LinkedHashSet<Citation>();
        for(var deployment:ref.merges) {
            var v=deployment.version;
            if(!snapshot.versions.contains(v)) continue;
            var access=sync.verified(project,account,v.repositoryId());
            if(access==null) continue;
            var reader=new Reader(project,account,access,deployment.repository);
            var proof=reader.citations(deployment.evidence);
            selected.add(new MergeRequestId(v.repositoryId(),v.mr()));
            details.add(access.repository()+" !"+v.mr()+" · "+v.sha()+" · "+(proof.isEmpty()?"实际部署待确认":"已上线"));
            proofs.addAll(proof);
        }
        if(selected.isEmpty()) return;
        sources.addAll(proofs);
        if(task.status()==Status.CANCELLED) lines.add("已取消 · 以下为取消前的核对记录");
        lines.add(snapshot.environment);
        if(selected.size()!=task.picks.size() || view.target==null) lines.add("本次未覆盖全部资料，仅列出可核实的条目。");
        else {
            if(!ref.versionStatus.isEmpty()) lines.add(ref.versionStatus);
            if(!snapshot.release.isEmpty()) lines.add("负责人已同意上线");
            sources.addAll(snapshot.release);
        }
        lines.addAll(details);
        for(var item:snapshot.items) {
            if(item.merges.stream().anyMatch(m->!selected.contains(new MergeRequestId(m.repositoryId,m.mr)))) continue;
            lines.add(item.scenario+" · "+item.implementation+" · "+item.test+" "+item.todo);
            sources.addAll(item.evidence);
            sources.addAll(item.integration);
        }
    }
    // Starting a draft and detaching a repository must see one another's committed scope.
    private void lockProject(String project) {
        data.db.queryForObject("select id from delivery_project where id=? for update",String.class,project);
    }
    List<String> dependingOn(String project,long repositoryId,Long original) {
        var ids=data.db.queryForList("""
            select id from delivery_task where project=? and completed=false and draft_version is null and cancellation_reason is null
            """,String.class,project);
        var blockers=new ArrayList<String>();
        for(var id:ids) {
            var task=task(project,id);
            if(task.status()==Status.IN_PROGRESS && (Objects.equals(task.issueRepositoryId==null?original:task.issueRepositoryId,repositoryId)
                    || task.picks.stream().anyMatch(p->p.repositoryId==repositoryId))) blockers.add(id);
        }
        return blockers;
    }
    private Task task(String project,String id) {
        // An event-driven review can hold this row longer than H2's default two seconds.
        String lock=data.postgres?"for update":"for update wait 15";
        return data.db.query("select * from delivery_task where project=? and id=? "+lock,(r,i)->
            new Task(id,new Target(r.getString("repository"),r.getInt("ticket"),r.getInt("mr"),r.getString("environment"),r.getString("configuration")),
                r.getString("creator"),r.getString("owner_account"),r.getBoolean("completed"),r.getObject("draft_version",Integer.class),r.getString("target_sha"),r.getString("cancellation_reason"),
                r.getObject("issue_repository_id",Long.class),r.getString("merge_requests")==null?List.of():
                    sync.decode(r.getString("merge_requests"),new TypeReference<List<MergeRequestId>>(){}),
                r.getInt("responsibility_version"),r.getObject("viewed_revision",Integer.class),
                r.getString("viewed_by"),r.getString("viewed_at")),project,id).stream()
            .findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
    }
    private boolean member(String project,String account) {
        return !data.db.queryForList("select account from delivery_member where project=? and account=? and accepted=true for update",
            String.class,project,account).isEmpty();
    }
    private void event(String task,String action,String actor,String owner) {
        int seq=data.db.queryForObject("select count(*) from delivery_task_event where task=?",Integer.class,task)+1;
        data.db.update("insert into delivery_task_event values(?,?,?,?,?,?)",task,seq,action,actor,owner,Instant.now().toString());
    }
    @GetMapping List<Summary> list(@PathVariable String project,HttpServletRequest request) {
        projects.require(project,Accounts.current(request));
        return data.db.query("select id,creator,owner_account,completed,draft_version,cancellation_reason from delivery_task where project=? order by id",
            (r,i)->new Summary(r.getString(1),r.getString(2),r.getString(3),r.getBoolean(4),state(r.getBoolean(4),r.getObject(5,Integer.class),r.getString(6))),project);
    }
    private static String field(String value) {
        if(value==null) return "";
        if(value.length()>120) throw new ResponseStatusException(BAD_REQUEST);
        return value.strip();
    }
    private static void validate(int issue,int mr,String sha) {
        if(issue<=0 || mr<0 || sha!=null && (mr==0 || !sha.matches("[0-9a-fA-F]{40}|[0-9a-fA-F]{64}")))
            throw new ResponseStatusException(BAD_REQUEST);
    }
    private View savedDraft(String project,String id,String account) {
        var draft=task(project,id);
        var view=report(project,draft,account,false,null);
        if(view.target==null || view.target.mr()!=draft.target.mr()) throw new ResponseStatusException(NOT_FOUND);
        return view;
    }
    @GetMapping("/candidates")
    List<SelectedMerge> candidates(@PathVariable String project,@RequestParam long issueRepositoryId,@RequestParam int issue,
                                   HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        return runs.execute("candidates",response,()->{
            var source=sync.verified(project,account,issueRepositoryId);
            if(source==null || issue<=0) throw new ResponseStatusException(NOT_FOUND);
            return new RelatedMerges(sync,source,issue).discover(project,account);
        });
    }
    @PostMapping("/drafts")
    View draft(@PathVariable String project,@RequestBody TaskInput input,HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        return runs.execute("draft",response,()->data.tx.execute(tx->createDraft(project,account,input)));
    }
    @PostMapping("/{id}/copy")
    View copy(@PathVariable String project,@PathVariable String id,HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        return runs.execute("copy",response,()->data.tx.execute(tx->{
            var original=task(project,id);
            var source=sync.verified(project,account,original.issueRepositoryId);
            if(source==null) throw new ResponseStatusException(NOT_FOUND);
            var t=original.target.at(source.repository());
            if(sync.git.optional(source.token(),issuePath(t)).path("iid").asInt()!=t.issue())
                throw new ResponseStatusException(NOT_FOUND);
            var picks=t.mr()==0?original.picks:List.of(new MergeRequestId(source.id(),t.mr()));
            var readable=readableMerges(project,account,picks,null).stream()
                .map(SelectedMerge::id).toList();
            return createDraft(project,account,new TaskInput(t.issue(),0,t.environment(),null,t.configuration(),0,source.id(),readable));
        }));
    }
    private View createDraft(String project,String account,TaskInput input) {
        var access=sync.access(project,account,input.issueRepositoryId);
        if(access==null) throw new ResponseStatusException(NOT_FOUND);
        var scope=input.selection(access.id(),input.issue);
        String id=UUID.randomUUID().toString();
        data.db.update("""
            insert into delivery_task(id,project,repository,ticket,mr,environment,creator,owner_account,configuration,target_sha,draft_version,issue_repository_id,merge_requests)
            values(?,?,?,?,?,?,?,?,?,?,1,?,?)
            """,id,project,access.repository(),input.issue,scope.single,field(input.environment),account,account,
            field(input.configuration),input.sha,access.id(),sync.encode(scope.picks));
        event(id,"创建草稿",account,account);
        return savedDraft(project,id,account);
    }
    @PutMapping("/{id}/draft")
    View edit(@PathVariable String project,@PathVariable String id,@RequestBody TaskInput input,HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        return runs.execute("edit-draft",response,()->data.tx.execute(tx->{
            var task=task(project,id);
            task.requireDraft(account,input.version);
            var access=sync.access(project,account,input.issueRepositoryId==null?task.issueRepositoryId:input.issueRepositoryId);
            if(access==null) throw new ResponseStatusException(NOT_FOUND);
            if(task.needsMultiReport() && input.mergeRequests==null) throw new ResponseStatusException(CONFLICT);
            int ticket=input.issue==0?task.target.issue():input.issue;
            var scope=input.selection(access.id(),ticket);
            data.db.update("""
                update delivery_task set mr=?,environment=?,configuration=?,target_sha=?,draft_version=draft_version+1,
                    issue_repository_id=?,merge_requests=?,repository=?,ticket=? where id=?
                """,scope.single,field(input.environment),field(input.configuration),input.sha,access.id(),sync.encode(scope.picks),access.repository(),ticket,id);
            event(id,"修改草稿",account,account);
            return savedDraft(project,id,account);
        }));
    }
    @PostMapping("/{id}/start")
    View start(@PathVariable String project,@PathVariable String id,@RequestBody Start input,
               HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        return runs.execute("start",response,()->data.tx.execute(tx->{
            lockProject(project);
            var draft=task(project,id);
            draft.requireDraft(account,input.version);
            if(draft.target.mr()==0 && draft.picks.isEmpty() || draft.target.environment().isBlank()) throw new ResponseStatusException(CONFLICT);
            if(draft.needsMultiReport()) savedDraft(project,id,account);
            // This row stays locked until the first report and the state change commit together.
            data.db.update("update delivery_task set draft_version=null where id=?",id);
            event(id,"开始核对",account,account);
            var started=report(project,task(project,id),account,true,draft.sha);
            if(started.target==null) throw new ResponseStatusException(NOT_FOUND);
            return started;
        }));
    }
    @PostMapping View create(@PathVariable String project,@RequestBody TaskInput input,HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        if(input.issueRepositoryId!=null || input.mergeRequests!=null || input.issue<=0 || input.mr<=0 || input.environment==null || input.environment.isBlank() || input.environment.length()>120 || (input.configuration!=null && input.configuration.length()>120))
            throw new ResponseStatusException(BAD_REQUEST);
        return runs.execute("create",response,()->data.tx.execute(tx->{
            lockProject(project);
            var access=sync.access(project,account);
            if(access==null) throw new ResponseStatusException(CONFLICT,"请先连接 GitLab");
            String id=UUID.randomUUID().toString();
            data.db.update("""
                insert into delivery_task(id,project,repository,ticket,mr,environment,creator,owner_account,configuration,issue_repository_id)
                values(?,?,?,?,?,?,?,?,?,?)
                """,id,project,access.repository(),input.issue,input.mr,input.environment.strip(),account,account,input.configuration==null?"":input.configuration.strip(),access.id());
            event(id,"创建",account,account);
            return report(project,task(project,id),account,true,input.sha);
        }));
    }
    @GetMapping("/{id}") View detail(@PathVariable String project,@PathVariable String id,HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        return runs.execute("detail",response,()->data.tx.execute(tx->report(project,task(project,id),account,true,null)));
    }
    @PostMapping("/{id}/read")
    View read(@PathVariable String project,@PathVariable String id,@RequestBody(required=false) JsonNode body,
              HttpServletRequest request,HttpServletResponse response) {
        return confirm(project,id,Confirmation.parse(body),request,response,false);
    }
    @PostMapping("/{id}/complete")
    View complete(@PathVariable String project,@PathVariable String id,@RequestBody(required=false) JsonNode body,
                  HttpServletRequest request,HttpServletResponse response) {
        return confirm(project,id,Confirmation.parse(body),request,response,true);
    }
    private static class StaleReport extends RuntimeException {}
    @ExceptionHandler(StaleReport.class)
    @ResponseStatus(CONFLICT)
    Map<String,String> staleReport() {
        return Map.of("code","REPORT_REVIEW_REQUIRED","message","请重新加载页面，核对并明确阅读最新完整报告后再确认。");
    }
    private View confirm(String project,String id,Confirmation confirmation,HttpServletRequest request,
                         HttpServletResponse response,boolean complete) {
        String account=Accounts.current(request);
        projects.require(project,account);
        return runs.execute(complete?"complete":"read",response,()->{
            var confirmed=data.tx.execute(tx->{
                var task=task(project,id);
                if(!task.owner.equals(account)) throw new ResponseStatusException(FORBIDDEN);
                if(task.status()!=Status.IN_PROGRESS) throw new ResponseStatusException(CONFLICT);
                if(!member(project,account)) throw new ResponseStatusException(NOT_FOUND);
                // Lock in the same order as credential replacement, before sync rows.
                data.db.queryForObject("select gitlab_revision from delivery_account where account=? for update",Long.class,account);
                var view=checkedReport(project,task,account,confirmation,complete);
                if(view==null) return null;
                if(task.needsMultiReport()) {
                    // Earlier evidence may change while a later MR is investigated. Use fresh readers.
                    view=checkedReport(project,task,account,confirmation,complete);
                    if(view==null) return null;
                }
                var expected=confirmation.versions;
                String observed=null;
                if(!task.needsMultiReport() && !view.mergeRequests.isEmpty()) {
                    // A selected historical SHA can differ from the head seen before gathering evidence.
                    var merge=view.mergeRequests.get(0);
                    observed=data.db.queryForObject("select observed_head from delivery_task where id=?",String.class,id);
                    expected=List.of(new TestedVersion(merge.repositoryId,merge.mr,observed));
                }
                if(!currentVersions(project,account,view.mergeRequests,expected)) {
                    report(project,task,account,true,null);
                    return null;
                }
                GitLabReadGuard.requireCurrent(request,sync.personal,account);
                if(!complete) {
                    data.db.update("update delivery_task set viewed_revision=?,viewed_by=?,viewed_at=? where id=?",
                        confirmation.revision,account,Instant.now().toString(),id);
                    return view.afterRead();
                }
                // Keep the state and audit (and future outbox entry) in this same transaction.
                data.db.update("update delivery_task set completed=true where id=?",task.id);
                event(task.id,"完成",account,account);
                String status=observed==null?"":singleVersionStatus(project,task,view.target,view.latest().sha,observed);
                return new View(id,task.creator,account,true,new Reading(task.responsibilityVersion,true,false,false),
                    false,false,status,events(task),view.snapshots,Status.COMPLETED,view.target,null,view.sha,view.issueRepositoryId,view.mergeRequests);
            });
            // A rejected command still commits newly discovered evidence.
            if(confirmed==null) throw new StaleReport();
            return confirmed;
        });
    }
    private View checkedReport(String project,Task task,String account,Confirmation confirmation,boolean complete) {
        if(!sync.reconcileForCompletion(project,account,task.issueRepositoryId)) return null;
        var view=report(project,task,account,true,null);
        if(confirmation==null || !(complete?view.reading.canComplete:view.reading.canRead)) return null;
        return confirmation.matches(view.latest(),task.responsibilityVersion)?view:null;
    }
    @PostMapping("/{id}/cancel")
    View cancel(@PathVariable String project,@PathVariable String id,@RequestBody Cancellation input,
                HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        var membership=projects.require(project,account);
        return runs.execute("cancel",response,()->data.tx.execute(tx->{
            var task=task(project,id);
            if(task.status()!=Status.IN_PROGRESS) throw new ResponseStatusException(CONFLICT);
            if(!task.canCancel(account,membership.creator())) throw new ResponseStatusException(FORBIDDEN);
            if(input.reason==null || input.reason.matches("(?U)[\\s\\uFEFF]*")) throw new ResponseStatusException(BAD_REQUEST);
            data.db.update("update delivery_task set cancellation_reason=? where id=?",input.reason.strip(),id);
            event(id,"取消",account,task.owner);
            return report(project,task(project,id),account,false,null);
        }));
    }
    private static final String RESET_READING="""
        viewed_revision=null, viewed_by=null, viewed_at=null, responsibility_version=responsibility_version+1
        """;
    static void endResponsibility(DeliveryDatabase data,String project,String account) {
        data.db.update("update delivery_task set "+RESET_READING+"""
            where project=? and owner_account=? and draft_version is null and completed=false and cancellation_reason is null
            """,project,account);
    }
    @PostMapping("/{id}/transfer") View transfer(@PathVariable String project,@PathVariable String id,@RequestBody Transfer input,HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.owner(project,account);
        return runs.execute("transfer",response,()->data.tx.execute(tx->{
            lockProject(project);
            var task=task(project,id);
            if(task.status()!=Status.IN_PROGRESS || task.owner.equals(input.account)) throw new ResponseStatusException(CONFLICT);
            if(!member(project,input.account)) throw new ResponseStatusException(BAD_REQUEST);
            data.db.update("update delivery_task set owner_account=?,"+RESET_READING+" where id=?",input.account,id);
            event(id,"转交",account,input.account);
            return report(project,task(project,id),account,false,null);
        }));
    }
    private View report(String project,Task task,String account,boolean refresh,String selected) {
        return report(project,task,account,refresh,selected,null);
    }
    private View report(String project,Task task,String account,boolean refresh,String selected,
                        QuestionScope questionScope) {
        var membership=projects.require(project,account);
        if(!member(project,account)) throw new ResponseStatusException(NOT_FOUND);
        try {
            return readableReport(project,task,account,membership,refresh,selected,questionScope);
        } catch(ResponseStatusException failure) {
            // Cancellation is local. If GitLab is unavailable, expose only the project event history.
            if(task.status()!=Status.CANCELLED || !failure.getStatusCode().is5xxServerError()) throw failure;
            return new View(task.id,task.creator,task.owner,false,task.unread(),false,false,"",events(task),List.of(),
                Status.CANCELLED,null,null,null,null,List.of());
        }
    }
    private View readableReport(String project,Task task,String account,PrivateProjects.Project membership,boolean refresh,String selected,
                                QuestionScope questionScope) {
        var access=questionScope!=null && questionScope.unavailable.contains(task.issueRepositoryId)?
            null:sync.access(project,account,task.issueRepositoryId);
        var t=access==null?task.target:task.target.at(access.repository());
        var reader=new Reader(project,account,access,task.target.repository());
        var issue=reader.read(issuePath(t));
        var merge=t.mr()==0?null:reader.read(GitLab.mr(t.repository(),t.mr()));
        boolean readableIssue=issue!=null && issue.path("iid").asInt()==t.issue();
        if(task.needsMultiReport()) {
            var merges=readableMerges(project,account,task.picks,questionScope);
            boolean visible=readableIssue && merges.size()==task.picks.size();
            // Internal question filtering can verify a ticket without disclosing the complete task.
            boolean includeTicket=visible || questionScope!=null && readableIssue;
            var ticketReader=readableIssue?reader:new Reader(project,account,null);
            boolean active=task.status()==Status.IN_PROGRESS;
            var snapshots=!merges.isEmpty() && task.status()!=Status.DRAFT?
                new MultiMergeReport(this,data,sync,investigation,ticketReader).snapshots(task,merges,issue,visible && active && refresh && task.owner.equals(account)):
                List.<Snapshot>of();
            var latest=snapshots.isEmpty()?null:snapshots.get(snapshots.size()-1);
            String status=!visible?"部分资料不可访问":active?"清单已锁定":"";
            if(visible && task.completed && latest!=null && !currentVersions(project,account,merges,latest.versions))
                status="当前版本待核对";
            return new View(task.id,task.creator,task.owner,task.completed,task.reading(account,visible,latest),
                active && membership.creator().equals(account),
                task.canCancel(account,membership.creator()),status,events(task),snapshots,
                task.status(),includeTicket?t:null,task.draftVersion,null,visible?task.issueRepositoryId:null,merges);
        }
        boolean visible=readableIssue && (t.mr()==0 || merge!=null && merge.path("iid").asInt()==t.mr());
        var merges=visible && t.mr()!=0?List.of(new SelectedMerge(access.id(),t.repository(),t.mr())):List.<SelectedMerge>of();
        if(task.status()==Status.DRAFT) {
            Target editable=visible?t:null;
            if(!visible && readableIssue && task.owner.equals(account))
                editable=new Target(t.repository(),t.issue(),0,t.environment(),t.configuration());
            return new View(task.id,task.creator,task.owner,false,task.unread(),false,false,"",events(task),List.of(),
                Status.DRAFT,editable,task.draftVersion,visible?task.sha:null,editable==null?null:access.id(),merges);
        }
        var stored=new ArrayList<>(data.db.query("select revision,recorded,report from delivery_task_snapshot where task=? order by revision",
            (r,i)->new Stored(r.getInt(1),r.getString(2),sync.decode(r.getString(3),new TypeReference<Report>(){})),task.id));
        if(stored.isEmpty() && !visible) throw new ResponseStatusException(NOT_FOUND);
        boolean active=task.status()==Status.IN_PROGRESS;
        if(refresh && visible && active) {
            var last=stored.isEmpty()?null:stored.get(stored.size()-1).report;
            var prev=last==null?null:reader.atSnapshot(last).forReview(last);
            String head=merge.path("sha").asText();
            String observed=data.db.queryForObject("select observed_head from delivery_task where id=?",String.class,task.id);
            if(selected==null && head.equals(observed) && prev!=null) selected=prev.sha();
            Report current;
            if(task.owner.equals(account)) {
                current=investigation.investigate(project,account,t,access,issue,merge,selected,prev,task.target.repository());
                data.db.update("update delivery_task set observed_head=?,target_sha=? where id=?",head,current.sha(),task.id);
            } else {
                current=investigation.refreshTests(t,access.token(),issue,prev);
            }
            if(!current.equals(prev) || last!=null && !reader.atSnapshot(last).recordedPath.equals(t.repository())) {
                var entry=new Stored(stored.size()+1,Instant.now().toString(),current.recordedAt(t.repository()));
                data.db.update("insert into delivery_task_snapshot(task,revision,recorded,report) values(?,?,?,?)",
                    task.id,entry.revision,entry.at,sync.encode(entry.report));
                stored.add(entry);
            }
        }
        var snapshots=visible?stored.stream().map(s->project(s,t,reader.atSnapshot(s.report))).toList():List.<Snapshot>of();
        var latest=snapshots.isEmpty()?null:snapshots.get(snapshots.size()-1);
        boolean completed=task.completed;
        String status=visible && completed && latest!=null?
            singleVersionStatus(project,task,t,latest.sha,merge.path("sha").asText()):"";
        return new View(task.id,task.creator,task.owner,completed,task.reading(account,visible,latest),
            active && membership.creator().equals(account),
            task.canCancel(account,membership.creator()),status,events(task),snapshots,
            task.status(),visible?t:null,null,visible && !snapshots.isEmpty()?snapshots.get(snapshots.size()-1).sha:null,
            visible?access.id():null,merges);
    }
    private String singleVersionStatus(String project,Task task,Target t,String reviewed,String head) {
        if(reviewed.equals(head)) return "";
        boolean tracked=data.db.queryForObject("""
            select count(*) from delivery_task where project=? and repository=? and ticket=? and mr=? and environment=?
            and cancellation_reason is null and configuration=? and id<>? and target_sha=? and exists(select 1 from delivery_task_snapshot s where s.task=delivery_task.id)
            """,Integer.class,project,t.repository(),t.issue(),t.mr(),t.environment(),t.configuration(),task.id,head)>0;
        return tracked?"新版已有核对任务":"当前版本待核对";
    }
    private boolean currentVersions(String project,String account,List<SelectedMerge> merges,List<TestedVersion> versions) {
        for(var merge:merges) {
            var access=sync.verified(project,account,merge.repositoryId);
            if(access==null) return false;
            var head=sync.git.optional(access.token(),GitLab.mr(merge.repository,merge.mr));
            if(!versions.contains(new TestedVersion(merge.repositoryId,merge.mr,head.path("sha").asText()))) return false;
        }
        return true;
    }
    private List<SelectedMerge> readableMerges(String project,String account,List<MergeRequestId> picks,
                                                QuestionScope questionScope) {
        var sources=new HashMap<Long,RepositorySync.Access>();
        var result=new ArrayList<SelectedMerge>();
        for(var pick:picks) {
            if(questionScope!=null && !questionScope.test(pick)) continue;
            var access=sources.computeIfAbsent(pick.repositoryId,n->sync.verified(project,account,n));
            if(access==null) continue;
            var merge=sync.git.optional(access.token(),GitLab.mr(access.repository(),pick.mr));
            if(pick.matches(merge)) result.add(new SelectedMerge(access.id(),access.repository(),pick.mr));
        }
        return result;
    }
    private List<Event> events(Task task) {
        return data.db.query("select action,actor,assignee,occurred,lag(assignee) over(order by seq) from delivery_task_event where task=? order by seq",
            (r,i)->new Event(r.getString(1),r.getString(2),r.getString(3),r.getString(4),
                "取消".equals(r.getString(1))?task.cancellationReason:null,"转交".equals(r.getString(1))?r.getString(5):null),task.id);
    }
    class Reader {
        final RepositorySync.Access access;
        final Map<String,Optional<JsonNode>> cache=new HashMap<>();
        final String project,account,recordedPath;
        List<ApprovalHistory.Document> approvals;
        Reader ticketReader;
        Reader(String project,String account,RepositorySync.Access access) {
            this(project,account,access,access==null?null:access.repository());
        }
        Reader(String project,String account,RepositorySync.Access access,String recordedPath) {
            this.project=project;this.account=account;this.access=access;this.recordedPath=recordedPath;
        }
        // Older single-repository snapshots use the path stored on the task.
        Reader atSnapshot(Report report) {
            return report.recordedPath()==null || report.recordedPath().equals(recordedPath)?this:
                new Reader(project,account,access,report.recordedPath());
        }
        boolean owns(Source source) {
            return access!=null && (source.belongsTo(recordedPath) || source.belongsTo(access.repository()));
        }
        // The current access is pinned to the original numeric ID. Only rebase the stored path prefix.
        private Source current(Source source) {
            if(access==null || recordedPath.equals(access.repository()) || !source.belongsTo(recordedPath)) return source;
            String endpoint=GitLab.project(access.repository())+source.endpoint().substring(GitLab.project(recordedPath).length());
            String url=source.url().replace(sync.git.host+"/"+recordedPath+"/-/",sync.git.host+"/"+access.repository()+"/-/");
            return new Source(endpoint,url,source.quote(),source.approval());
        }
        // Recheck the same evidence under its verified repository ID. Keep stored snapshots immutable.
        Report forReview(Report previous) {
            if(recordedPath.equals(access.repository()) &&
                (ticketReader==null || ticketReader.recordedPath.equals(ticketReader.access.repository())))
                return previous.recordedAt(null);
            var sources=new HashMap<TestResult,Source>();
            var renamed=new HashMap<String,String>();
            for(var test:previous.tests()) {
                var owner=ticketReader!=null && test.source().endpoint().contains("/issues/")?ticketReader:this;
                var source=owner.current(test.source());
                sources.put(test,source);
                renamed.put(test.key(),TestResult.key(source));
            }
            // Only translate links already verified by readJobs. The trace is still checked on every read.
            var tests=previous.tests().stream().map(test->new TestResult(test.scenario(),test.sha(),test.environment(),
                test.configuration(),test.outcome(),sources.get(test),renamed.getOrDefault(test.corrects(),test.corrects()),
                test.observation(),test.subject(),test.log()==null?null:current(test.log()),test.versions())).toList();
            var acceptance=new HashMap<String,List<String>>();
            previous.acceptance().forEach((scenario,keys)->acceptance.put(scenario,
                keys.stream().map(key->renamed.getOrDefault(key,key)).toList()));
            if(ticketReader!=null) return new Report(previous.sha(),previous.items(),tests,previous.releases(),
                previous.deployments(),acceptance);
            var items=previous.items().stream().map(item->new Item(item.scenario(),item.gate(),
                item.approvals().stream().map(this::current).toList(),item.code(),item.fingerprint(),
                item.implementation()==null?null:current(item.implementation()))).toList();
            return new Report(previous.sha(),items,tests,previous.releases().stream().map(this::current).toList(),
                previous.deployments().stream().map(this::current).toList(),acceptance);
        }
        Citation citation(Source source) {
            if(ticketReader!=null && ticketReader.owns(source)) return ticketReader.citation(source);
            return new Citation(current(source).url(),source.quote());
        }
        JsonNode read(String endpoint) {
            if(access==null) return null;
            return cache.computeIfAbsent(endpoint,key->{
                try {
                    var n=sync.git.optional(access.token(),key);
                    return n==null || n.isNull()?Optional.empty():Optional.of(n);
                } catch(ResponseStatusException e) {
                    if(e.getStatusCode().is5xxServerError()) throw e;
                    return Optional.empty();
                }
            }).orElse(null);
        }
        boolean allows(Source source) {
            if(source==null) return false;
            if(ticketReader!=null && ticketReader.owns(source))
                return ticketReader.allows(source);
            if(!owns(source)) return false;
            var live=read(current(source).endpoint());
            if(live==null) return false;
            if(source.approval()!=null) {
                if(approvals==null) approvals=investigation.readableApprovals(project,account,access);
                if(!investigation.readable(source.approval(),approvals)) return false;
            }
            return source.matches(live);
        }
        List<Citation> citations(List<Source> sources) {
            return sources.stream().filter(this::allows).map(this::citation).toList();
        }
    }
    Snapshot project(Stored stored,Target t,Reader reader) {
        var report=stored.report;
        var rows=new ArrayList<Row>();
        boolean fullyVisible=!report.items().isEmpty();
        boolean verified=fullyVisible;
        for(var item:report.items()) {
            if(!item.approvals().stream().allMatch(reader::allows)) {fullyVisible=false;verified=false;continue;}
            var citations=new ArrayList<>(reader.citations(item.approvals()));
            String implementation="无法确定";
            if(reader.allows(item.implementation())) {
                implementation=item.code();
                citations.add(reader.citation(item.implementation()));
            } else if(item.implementation()!=null) fullyVisible=false;
            var outcomes=new HashSet<String>();
            var investigated=report.acceptance().getOrDefault(item.scenario(),List.of());
            boolean hiddenFailure=false;
            var corrected=new HashSet<String>();
            for(var test:report.tests()) {
                if(test.scenario().equals(item.scenario()) && test.matches(t,report.sha()) &&
                    test.outcome().equals("pass") && reader.allows(test.source()) && reader.allows(test.log())) {
                    corrected.add(test.corrects());citations.add(reader.citation(test.log()));
                }
            }
            for(var test:report.tests()) {
                if(!test.scenario().equals(item.scenario()) || !test.matches(t,report.sha())) continue;
                if(reader.allows(test.source()) && investigated.contains(test.key())) {
                    citations.add(reader.citation(test.source()));
                    if(!test.outcome().equals("fail") || !corrected.contains(test.key()))
                        outcomes.add(test.outcome());
                } else if(test.outcome().equals("fail") && !corrected.contains(test.key()))
                    hiddenFailure=true;
            }
            String test=outcomes.size()>1?"结果矛盾":outcomes.contains("fail")?"失败":outcomes.contains("pass")?"通过":"待测试";
            String todo=!item.gate().equals("已获批")?item.gate():switch(test) {
                case "失败" -> "修复并复测";
                case "结果矛盾" -> "查明差异并复测";
                case "待测试" -> "补测";
                default -> implementation.equals("符合")?"":"核实实现";
            };
            boolean acceptanceChecked=report.acceptance().containsKey(item.scenario());
            if(todo.isEmpty() && !acceptanceChecked) todo="等待验收调查";
            fullyVisible &= !hiddenFailure;
            verified &= todo.isEmpty() && !hiddenFailure;
            rows.add(new Row(item.scenario(),item.gate(),implementation,test,todo,citations));
        }
        return new Snapshot(stored.revision,stored.at,report.sha(),t.environment(),t.configuration(),rows,reader.citations(report.releases()),
            reader.citations(report.deployments()),verified,fullyVisible,List.of());
    }
}
