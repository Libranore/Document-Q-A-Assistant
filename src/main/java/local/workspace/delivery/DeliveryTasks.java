package local.workspace.delivery;

import com.fasterxml.jackson.annotation.JsonCreator;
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
    record TaskInput(int issue,int mr,String environment,String sha,String configuration,JsonNode version,
                     Long issueRepositoryId,List<MergeRequestId> mergeRequests) {
        // Only the command DTO parses incoming identifiers. Persisted MergeRequestId records
        // keep their original representation, and omitted fields still support legacy edits.
        @JsonCreator(mode=JsonCreator.Mode.DELEGATING)
        static TaskInput parse(JsonNode body) {
            if(!body.isObject()) throw new ResponseStatusException(BAD_REQUEST);
            List<MergeRequestId> merges=null;
            if(body.hasNonNull("mergeRequests")) {
                if(!body.get("mergeRequests").isArray()) throw new ResponseStatusException(BAD_REQUEST);
                merges=new ArrayList<>();
                for(var item:body.get("mergeRequests"))
                    merges.add(new MergeRequestId(repository(item.path("repositoryId")),Confirmation.integer(item.path("mr"))));
            }
            return new TaskInput(body.hasNonNull("issue")?Confirmation.integer(body.get("issue")):0,
                body.hasNonNull("mr")?Confirmation.integer(body.get("mr")):0,
                body.path("environment").asText(null),Confirmation.sha(body),body.path("configuration").asText(null),
                body.get("version"),body.hasNonNull("issueRepositoryId")?repository(body.get("issueRepositoryId")):null,merges);
        }
        private static long repository(JsonNode value) {
            if(!value.isIntegralNumber() || !value.canConvertToLong() || value.longValue()<=0)
                throw new ResponseStatusException(BAD_REQUEST);
            return value.longValue();
        }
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
    record Transfer(String account,JsonNode responsibilityVersion) {}
    record Cancellation(String reason,JsonNode responsibilityVersion) {}

    private void requireTerm(Task task,JsonNode version) {
        if(version!=null && Confirmation.integer(version)!=task.responsibilityVersion)
            throw new ResponseStatusException(CONFLICT);
    }

    private View responsibilityOnly(Task task,String creator,String account) {
        return new View(task.id,task.creator,task.owner,task.completed,task.unread(),
            task.status()==Status.IN_PROGRESS && creator.equals(account),task.canCancel(account,creator),
            "",events(task),List.of(),task.status(),null,null,null,null,List.of());
    }
    enum Status { DRAFT, IN_PROGRESS, COMPLETED, CANCELLED }
    record Start(JsonNode version) {}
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
        void requireDraft(String account,JsonNode version) {
            if(!owner.equals(account)) throw new ResponseStatusException(FORBIDDEN);
            if(status()!=Status.DRAFT || version==null || Confirmation.integer(version)!=draftVersion) throw new ResponseStatusException(CONFLICT);
        }
    }
    private static Status state(boolean completed,Integer version,String cancellationReason) {
        return state(completed,version,cancellationReason!=null);
    }
    static Status state(boolean completed,Integer version,boolean cancelled) {
        if(cancelled) return Status.CANCELLED;
        return completed?Status.COMPLETED:version==null?Status.IN_PROGRESS:Status.DRAFT;
    }
    record Summary(String id,String creator,String owner,boolean completed,Status status) {}
    record Event(String action,String actor,String assignee,String at,String reason,String from) {}
    record Citation(String url,String quote,String digest) {
        Citation(String url,String quote) {this(url,quote,EvidenceSearch.digest(url+"\n"+quote));}
    }
    record MergeCheck(long repositoryId,String repository,int mr,String sha,String review,String implementation,
                      String test,List<Citation> evidence,List<Citation> discussions,List<Citation> suggestions,
                      @JsonInclude(JsonInclude.Include.NON_EMPTY) List<Citation> deployment) {}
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
    private final BriefCache briefs;
    private final NotificationEvents notices;
    DeliveryTasks(DeliveryDatabase data,RepositorySync sync,PrivateProjects projects,TaskInvestigation investigation,ProjectEvidence evidence,DeliveryRuns runs,BriefCache briefs,NotificationEvents notices) {
        this.notices=notices;
        this.briefs=briefs;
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
    record AnswerRef(String task,int revision,String versionStatus,List<Source> deployments,List<MergeDeployment> merges,List<TestResult> jobs) {
        AnswerRef {jobs=jobs==null?List.of():List.copyOf(jobs);}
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
    List<AnswerRef> lookup(String project,String account,ProjectEvidence.Scope scope) {
        if(scope.strict() || scope.mode()!=null && scope.merges().isEmpty()) return List.of();
        var matching=matchingMerges(project,account,scope);
        java.util.function.Predicate<MergeRequestId> includes=merge->
            (scope.mode()==null || scope.merges().stream().anyMatch(m->m.repositoryId()==merge.repositoryId() && m.mr()==merge.mr())) &&
            (scope.repositoryId()==null || scope.repositoryId()==merge.repositoryId()) &&
            (scope.mr()==null || scope.mr()==merge.mr()) && (matching==null || matching.contains(merge));
        var result=new ArrayList<AnswerRef>();
        var ids=data.db.queryForList("select id from delivery_task where project=? and draft_version is null and cancellation_reason is null order by id",String.class,project);
        for(String id:ids) data.tx.executeWithoutResult(tx->{
            var task=task(project,id);
            if(task.status()==Status.CANCELLED || scope.issue()!=null && scope.issue()!=task.target.issue()) return;
            if(scope.issue()!=null && scope.repositoryId()!=null && task.issueRepositoryId!=null &&
                !scope.repositoryId().equals(task.issueRepositoryId)) return;
            if(task.needsMultiReport()) {
                if(task.picks.stream().noneMatch(includes)) return;
            } else {
                var access=sync.verified(project,account,task.issueRepositoryId);
                if(access==null || !includes.test(new MergeRequestId(access.id(),task.target.mr()))) return;
            }
            // Questions only inspect existing revisions. Even the owner must explicitly refresh a report.
            var view=report(project,task,account,false,null);
            if(view.snapshots.isEmpty() || scope.issue()!=null && view.target==null) return;
            var snapshot=view.snapshots.get(view.snapshots.size()-1);
            if(!task.needsMultiReport()) {
                var access=sync.access(project,account,task.issueRepositoryId);
                if(access!=null && (scope.mode()==null || scope.merges().contains(
                        new ProjectEvidence.Merge(access.id(),task.target.mr(),snapshot.sha))))
                    result.add(new AnswerRef(id,snapshot.revision,view.versionStatus,
                        investigation.deployments(view.target,access.token(),snapshot.sha),List.of(),
                        scope.mode()==null && task.status()==Status.IN_PROGRESS?
                            investigation.jobs(view.target,access.token(),snapshot.sha):List.of()));
                return;
            }
            var deployments=new ArrayList<MergeDeployment>();
            for(var version:snapshot.versions) {
                if(!includes.test(new MergeRequestId(version.repositoryId(),version.mr()))) continue;
                if(scope.mode()!=null && !scope.merges().contains(
                        new ProjectEvidence.Merge(version.repositoryId(),version.mr(),version.sha()))) continue;
                var access=sync.verified(project,account,version.repositoryId());
                if(access==null) continue;
                var target=task.target.at(access.repository());
                deployments.add(new MergeDeployment(version,access.repository(),investigation.deployments(target,access.token(),version.sha())));
            }
            if(!deployments.isEmpty()) result.add(new AnswerRef(id,snapshot.revision,view.versionStatus,List.of(),deployments,List.of()));
        });
        return result;
    }
    record ReleaseVersion(String repository,int mr,String sha,List<String> deploymentTimes) {}
    record ReleaseCheck(String scenario,String approval,String implementation,String test,String todo) {
        ReleaseCheck(Row item) {this(item.scenario,item.approval,item.implementation,item.test,item.todo);}
    }
    record ReleaseReport(int revision,String at,String environment,List<ReleaseVersion> versions,List<ReleaseCheck> checks) {}
    record ReleaseAnswer(String text,List<Citation> sources,List<ReleaseReport> reports) {}
    // Use the same cached response as the citation permission check. The deployment
    // must still describe the exact SHA and environment requested at question time.
    private ReleaseVersion releaseVersion(Reader reader,int mr,String sha,String environment,List<Source> stored,
                                          Set<Citation> sources) {
        var times=new ArrayList<String>();
        for(var source:stored) {
            if(!reader.allows(source)) continue;
            var live=reader.read(reader.current(source).endpoint());
            if(!sha.equals(live.path("sha").asText()) || !"success".equals(live.path("status").asText()) ||
                !environment.equals(live.path("environment").path("name").asText())) continue;
            sources.add(reader.citation(source));
            times.add(live.path("finished_at").asText(""));
        }
        return new ReleaseVersion(reader.access.repository(),mr,sha,times);
    }
    ReleaseAnswer answer(String project,String account,List<AnswerRef> refs) {
        var lines=new ArrayList<String>();
        var sources=new LinkedHashSet<Citation>();
        var reports=new ArrayList<ReleaseReport>();
        for(var ref:refs) data.tx.executeWithoutResult(tx->{
            var task=task(project,ref.task);
            var view=report(project,task,account,false,null);
            if(view.snapshots.isEmpty()) return;
            for(var s:view.snapshots) if(s.revision==ref.revision) {
                if(task.needsMultiReport()) {
                    appendMultiRelease(project,account,task,view,s,ref,lines,sources,reports);
                    continue;
                }
                var access=sync.access(project,account,task.issueRepositoryId);
                if(access==null || !access.healthy()) continue;
                var reader=new Reader(project,account,access,task.target.repository());
                if(task.status()==Status.CANCELLED) lines.add("已取消 · 以下为取消前的核对记录");
                lines.add(s.environment+" · "+s.sha);
                if(!ref.versionStatus.isEmpty()) lines.add(ref.versionStatus);
                if(!s.release.isEmpty()) lines.add("负责人已同意上线");
                sources.addAll(s.release);
                var version=releaseVersion(reader,task.target.mr(),s.sha,s.environment,ref.deployments,sources);
                lines.add(version.deploymentTimes.isEmpty()?"实际部署待确认":"已上线");
                var checks=new ArrayList<ReleaseCheck>();
                for(var item:s.items) {
                    boolean conflict=false;
                    sources.addAll(item.evidence);
                    for(var job:ref.jobs) {
                        if(!job.scenario().equals(item.scenario) || !reader.allows(job.source())) continue;
                        boolean conflicting=item.test.equals("通过") && job.outcome().equals("fail")
                            || item.test.equals("失败") && job.outcome().equals("pass");
                        if(conflicting && item.evidence.stream().noneMatch(e->e.digest().equals(job.key()))) {
                            conflict=true;
                            sources.add(reader.citation(job.source()));
                        }
                    }
                    // Derive both views from the same readable evidence. The stored
                    // report remains the historical result at its original revision.
                    var check=conflict
                        ?new ReleaseCheck(item.scenario,item.approval,item.implementation,"结果矛盾",
                            item.approval.equals("已获批")?"查明差异并复测":item.approval+"，查明差异并复测")
                        :new ReleaseCheck(item);
                    checks.add(check);
                    lines.add(check.scenario+" · "+check.implementation+" · "+check.test+" "+check.todo);
                    if(conflict) lines.add(item.scenario+" · 新增测试与报告结果矛盾。历史报告 V"+s.revision+" · "+s.at+" · "+item.test+"。");
                }
                reports.add(new ReleaseReport(s.revision,s.at,s.environment,List.of(version),checks));
            }
        });
        return new ReleaseAnswer(lines.isEmpty()?"目前没有可核实的交付依据。":String.join("\n",lines),List.copyOf(sources),reports);
    }
    private void appendMultiRelease(String project,String account,Task task,View view,Snapshot snapshot,AnswerRef ref,
                                    List<String> lines,Set<Citation> sources,List<ReleaseReport> reports) {
        var versions=new ArrayList<ReleaseVersion>();
        var checks=new ArrayList<ReleaseCheck>();
        var selected=new HashSet<MergeRequestId>();
        var details=new ArrayList<String>();
        for(var deployment:ref.merges) {
            var v=deployment.version;
            if(!snapshot.versions.contains(v)) continue;
            var access=sync.verified(project,account,v.repositoryId());
            if(access==null) continue;
            var reader=new Reader(project,account,access,deployment.repository);
            var version=releaseVersion(reader,v.mr(),v.sha(),snapshot.environment,deployment.evidence,sources);
            versions.add(version);
            selected.add(new MergeRequestId(v.repositoryId(),v.mr()));
            details.add(access.repository()+" !"+v.mr()+" · "+v.sha()+" · "+(version.deploymentTimes.isEmpty()?"实际部署待确认":"已上线"));
        }
        if(selected.isEmpty()) return;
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
            checks.add(new ReleaseCheck(item));
        }
        reports.add(new ReleaseReport(snapshot.revision,snapshot.at,snapshot.environment,versions,checks));
    }
    // Starting a draft and detaching a repository must see one another's committed scope.
    private void lockProject(String project) {
        // A concurrent start holds the project until its first report commits.
        // Use the same bounded H2 wait as the task lock below.
        String lock=data.postgres?"for update":"for update wait 15";
        data.db.queryForObject("select id from delivery_project where id=? "+lock,String.class,project);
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
        return loadTask(project,id,data.postgres?"for update":"for update wait 15");
    }
    private Task loadTask(String project,String id,String lock) {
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
        String project=data.db.queryForObject("select project from delivery_task where id=?",String.class,task);
        if(!action.contains("草稿"))
            notices.watched(project,"task",task,"event/"+seq,action.equals("转交") || action.equals("创建") || action.equals("开始核对")?owner:null);
        briefs.changed(project);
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
    record DraftSource(long id,String path) {}
    record ScopeView(String id,String owner,Status status,Integer draftVersion,Long issueRepositoryId,
                     Target target,List<SelectedMerge> mergeRequests,boolean repair,String sha) {}

    private String connectionGeneration(String project,String account) {
        return data.db.queryForList("select generation from delivery_connection where project=? and account=?",
            String.class,project,account).stream().findFirst().orElse(null);
    }

    // GitLabReadGuard protects the personal binding. A project may independently pause its
    // connection or detach a repository while a later repository is being read.
    private Set<DraftSource> currentSources(String project,String account,String generation) {
        var sources=data.db.query("""
            select r.repository_id,r.path,c.generation
            from delivery_connection c join delivery_project p on p.id=c.project
            join delivery_repository r on r.project=c.project and r.instance=p.gitlab_host
            left join delivery_gitlab_binding b on b.account=c.account and b.instance=r.instance
            where c.project=? and c.account=? and c.paused=false and r.attached=true and r.instance=?
              and ((c.oauth=false and r.repository_id=p.repository_id)
                   or (b.account is not null and (b.expires_at is null or b.expires_at<>0)))
            """,(r,i)->{
                // The first verified read may lazily establish a personal connection.
                if(generation!=null && !generation.equals(r.getString(3))) throw new ResponseStatusException(CONFLICT);
                return new DraftSource(r.getLong(1),r.getString(2));
            },project,account,sync.git.host);
        projects.require(project,account);
        return new HashSet<>(sources);
    }

    private String sourcesRevision(String project,String account) {
        var generation=connectionGeneration(project,account);
        var linked=currentSources(project,account,generation).stream()
            .sorted(Comparator.comparingLong(DraftSource::id)).toList();
        return EvidenceSearch.digest(sync.encode(Arrays.asList(project,account,generation,
            sync.personal.readVersion(account),linked)));
    }
    record DraftSources(List<DraftSource> sources,boolean partial,String revision) {}
    @GetMapping("/sources")
    DraftSources sources(@PathVariable String project,HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        return runs.execute("draft-sources",response,()->{
            String generation=connectionGeneration(project,account);
            var sources=new ArrayList<DraftSource>();
            boolean partial=false;
            for(long id:sync.repositories(project)) {
                try {
                    var access=sync.verified(project,account,id);
                    if(access!=null) sources.add(new DraftSource(id,access.repository()));
                } catch(ResponseStatusException error) {
                    if(!error.getStatusCode().is5xxServerError()) throw error;
                    partial=true;
                }
            }
            sources.retainAll(currentSources(project,account,generation));
            return new DraftSources(sources,partial,sourcesRevision(project,account));
        });
    }

    // Reading a scope must not refresh evidence, open a report or reveal inaccessible MR identifiers.
    @GetMapping("/{id}/scope")
    ScopeView scope(@PathVariable String project,@PathVariable String id,HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        return runs.execute("draft-scope",response,()->readScope(project,id,account));
    }

    ScopeView readScope(String project,String id,String account) {
        projects.require(project,account);
        // Do not hold task or member locks while checking GitLab for the open editor.
        String generation=connectionGeneration(project,account);
        var task=loadTask(project,id,"");
        var access=sync.verified(project,account,task.issueRepositoryId);
        if(access==null) throw new ResponseStatusException(NOT_FOUND);
        var target=task.target.at(access.repository());
        var issue=sync.git.optional(access.token(),issuePath(target));
        if(issue.path("iid").asInt()!=target.issue()) throw new ResponseStatusException(NOT_FOUND);
        var picks=target.mr()==0?task.picks:List.of(new MergeRequestId(access.id(),target.mr()));
        var visible=readableMerges(project,account,picks);
        var current=currentSources(project,account,generation);
        if(!current.contains(new DraftSource(access.id(),access.repository()))) throw new ResponseStatusException(NOT_FOUND);
        visible.removeIf(m->!current.contains(new DraftSource(m.repositoryId,m.repository)));
        boolean partial=visible.size()!=picks.size();
        boolean repair=partial && task.status()==Status.DRAFT && task.owner.equals(account);
        Target filtered=partial ? (repair ? new Target(target.repository(),target.issue(),0,
            target.environment(),target.configuration()) : null) : target;
        return new ScopeView(id,task.owner,task.status(),task.draftVersion,filtered==null?null:access.id(),
            filtered,visible,repair,partial?null:task.sha);
    }

    private View checkedDraftWrite(HttpServletRequest request,String project,String account,
                                   java.util.function.Supplier<View> write) {
        String generation=connectionGeneration(project,account);
        var result=write.get();
        // report() already locked accepted membership. Pin only the selected associations
        // in stable order, then the connection. Never acquire the project lock after a task.
        var selected=new HashSet<DraftSource>();
        selected.add(new DraftSource(result.issueRepositoryId,result.target.repository()));
        for(var m:result.mergeRequests) selected.add(new DraftSource(m.repositoryId,m.repository));
        for(var source:selected.stream().sorted(Comparator.comparingLong(DraftSource::id)).toList())
            data.db.queryForList("""
                select repository_id from delivery_repository
                where project=? and instance=? and repository_id=? for update
                """,Long.class,project,sync.git.host,source.id);
        data.db.queryForList("select generation from delivery_connection where project=? and account=? for update",
            String.class,project,account);
        if(!currentSources(project,account,generation).containsAll(selected)) throw new ResponseStatusException(CONFLICT);
        GitLabReadGuard.requireCurrent(request,sync.personal,account);
        return result;
    }
    @PostMapping("/drafts")
    View draft(@PathVariable String project,@RequestBody TaskInput input,HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        return runs.execute("draft",response,()->data.tx.execute(tx->{
            String expected=request.getHeader("X-Draft-Sources-Revision");
            if(expected!=null && !expected.equals(sourcesRevision(project,account)))
                throw new ResponseStatusException(CONFLICT);
            var result=checkedDraftWrite(request,project,account,()->createDraft(project,account,input));
            projects.lockTarget(request,project,account);
            if(expected!=null && !expected.equals(sourcesRevision(project,account)))
                throw new ResponseStatusException(CONFLICT);
            return result;
        }));
    }
    @PostMapping("/{id}/copy")
    View copy(@PathVariable String project,@PathVariable String id,HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        return runs.execute("copy",response,()->data.tx.execute(tx->checkedDraftWrite(request,project,account,()->{
            var original=task(project,id);
            var source=sync.verified(project,account,original.issueRepositoryId);
            if(source==null) throw new ResponseStatusException(NOT_FOUND);
            var t=original.target.at(source.repository());
            if(sync.git.optional(source.token(),issuePath(t)).path("iid").asInt()!=t.issue())
                throw new ResponseStatusException(NOT_FOUND);
            var picks=t.mr()==0?original.picks:List.of(new MergeRequestId(source.id(),t.mr()));
            var readable=readableMerges(project,account,picks).stream()
                .map(SelectedMerge::id).toList();
            return createDraft(project,account,new TaskInput(t.issue(),0,t.environment(),null,t.configuration(),null,source.id(),readable));
        })));
    }
    private View createDraft(String project,String account,TaskInput input) {
        var access=sync.verified(project,account,input.issueRepositoryId);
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
        return runs.execute("edit-draft",response,()->data.tx.execute(tx->checkedDraftWrite(request,project,account,()->{
            var task=task(project,id);
            task.requireDraft(account,input.version);
            var access=sync.verified(project,account,input.issueRepositoryId==null?task.issueRepositoryId:input.issueRepositoryId);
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
        })));
    }
    @PostMapping("/{id}/start")
    View start(@PathVariable String project,@PathVariable String id,@RequestBody Start input,
               HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        return runs.execute("start",response,()->data.tx.execute(tx->checkedDraftWrite(request,project,account,()->{
            lockProject(project);
            var draft=task(project,id);
            draft.requireDraft(account,input.version);
            if(draft.target.mr()==0 && draft.picks.isEmpty() || draft.target.environment().isBlank()) throw new ResponseStatusException(CONFLICT);
            if(draft.needsMultiReport()) savedDraft(project,id,account);
            // This row stays locked until the first report and the state change commit together.
            data.db.update("update delivery_task set draft_version=null where id=?",id);
            event(id,"开始核对",account,account);
            var started=report(project,task(project,id),account,true,draft.sha);
            if(started.target==null || started.snapshots.isEmpty()) throw new ResponseStatusException(NOT_FOUND);
            return started;
        })));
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
        return inspect(project,id,Accounts.current(request),response,true);
    }
    View inspect(String project,String id,String account,HttpServletResponse response,boolean refresh) {
        projects.require(project,account);
        return runs.execute(refresh?"detail":"report-access",response,
            ()->data.tx.execute(tx->report(project,task(project,id),account,refresh,null)));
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
    static class StaleReport extends RuntimeException {}
    @ExceptionHandler(StaleReport.class)
    @ResponseStatus(CONFLICT)
    Map<String,String> staleReport() {
        return Map.of("code","REPORT_REVIEW_REQUIRED","message","请重新加载页面，核对并明确阅读最新完整报告后再确认。");
    }
    View confirm(String project,String id,Confirmation confirmation,HttpServletRequest request,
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
                if(!task.needsMultiReport() && !view.mergeRequests.isEmpty()) {
                    // A selected historical SHA can differ from the head seen before gathering evidence.
                    var merge=view.mergeRequests.get(0);
                    String observed=data.db.queryForObject("select observed_head from delivery_task where id=?",String.class,id);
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
                return new View(id,task.creator,account,true,new Reading(task.responsibilityVersion,true,false,false),
                    false,false,"",events(task),view.snapshots,Status.COMPLETED,view.target,null,view.sha,view.issueRepositoryId,view.mergeRequests);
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
            lockProject(project);
            var task=task(project,id);
            projects.require(project,account);
            requireTerm(task,input.responsibilityVersion);
            if(task.status()!=Status.IN_PROGRESS) throw new ResponseStatusException(CONFLICT);
            if(!task.canCancel(account,membership.creator())) throw new ResponseStatusException(FORBIDDEN);
            String reason=input.reason==null?"":input.reason.replaceAll("(?U)^[\\s\\p{Cf}\\p{Cc}]+|[\\s\\p{Cf}\\p{Cc}]+$","");
            if(reason.isEmpty()) throw new ResponseStatusException(BAD_REQUEST);
            data.db.update("update delivery_task set cancellation_reason=? where id=?",reason,id);
            event(id,"取消",account,task.owner);
            if(input.responsibilityVersion!=null) return responsibilityOnly(task(project,id),membership.creator(),account);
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
            requireTerm(task,input.responsibilityVersion);
            if(task.status()!=Status.IN_PROGRESS || task.owner.equals(input.account)) throw new ResponseStatusException(CONFLICT);
            if(!member(project,input.account)) throw new ResponseStatusException(BAD_REQUEST);
            data.db.update("update delivery_task set owner_account=?,"+RESET_READING+" where id=?",input.account,id);
            event(id,"转交",account,input.account);
            notices.transfer(project,id,input.account,task.responsibilityVersion+1);
            if(input.responsibilityVersion!=null) return responsibilityOnly(task(project,id),account,account);
            return report(project,task(project,id),account,false,null);
        }));
    }
    private View report(String project,Task task,String account,boolean refresh,String selected) {
        var membership=projects.require(project,account);
        if(!member(project,account)) throw new ResponseStatusException(NOT_FOUND);
        try {
            var view=readableReport(project,task,account,membership,refresh,selected);
            if(refresh && task.status()==Status.IN_PROGRESS && account.equals(task.owner)) {
                DutyCycles.observe(data,sync,project,view);
                notices.report(project,view);
            }
            return view;
        } catch(ResponseStatusException failure) {
            // Cancellation is local. If GitLab is unavailable, expose only the project event history.
            if(task.status()!=Status.CANCELLED || !failure.getStatusCode().is5xxServerError()) throw failure;
            return new View(task.id,task.creator,task.owner,false,task.unread(),false,false,"",events(task),List.of(),
                Status.CANCELLED,null,null,null,null,List.of());
        }
    }
    private View readableReport(String project,Task task,String account,PrivateProjects.Project membership,boolean refresh,String selected) {
        var access=task.status()==Status.DRAFT?sync.verified(project,account,task.issueRepositoryId):
            sync.access(project,account,task.issueRepositoryId);
        var t=access==null?task.target:task.target.at(access.repository());
        var reader=new Reader(project,account,access,task.target.repository());
        var issue=reader.read(issuePath(t));
        var merge=t.mr()==0?null:reader.read(GitLab.mr(t.repository(),t.mr()));
        boolean readableIssue=issue!=null && issue.path("iid").asInt()==t.issue();
        if(task.needsMultiReport()) {
            var merges=readableMerges(project,account,task.picks);
            boolean visible=readableIssue && merges.size()==task.picks.size();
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
                task.status(),visible?t:null,task.draftVersion,null,visible?task.issueRepositoryId:null,merges);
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
            var prev=stored.isEmpty()?null:stored.get(stored.size()-1).report;
            String head=merge.path("sha").asText();
            String observed=data.db.queryForObject("select observed_head from delivery_task where id=?",String.class,task.id);
            if(selected==null && head.equals(observed) && prev!=null) selected=prev.sha();
            Report current;
            if(task.owner.equals(account)) {
                current=investigation.investigate(task.id,project,account,t,access,issue,merge,selected,prev);
                data.db.update("update delivery_task set observed_head=?,target_sha=? where id=?",head,current.sha(),task.id);
            } else {
                current=investigation.refreshTests(task.id,project,account,t,access.token(),issue,prev);
            }
            if(!current.equals(prev)) {
                var entry=new Stored(stored.size()+1,Instant.now().toString(),current);
                data.db.update("insert into delivery_task_snapshot(task,revision,recorded,report) values(?,?,?,?)",
                    task.id,entry.revision,entry.at,sync.encode(current));
                if(!task.owner.equals(account)) {
                    // A different reader changed the evidence. Only the owner's next check can restore its verdict.
                    data.db.update("""
                        update delivery_duty_cycle set access_key='' where task=?
                        and cycle=(select max(cycle) from delivery_duty_cycle where task=?)
                        """,task.id,task.id);
                }
                stored.add(entry);
            }
        }
        var snapshots=visible?stored.stream().map(s->project(s,t,reader)).toList():List.<Snapshot>of();
        var latest=snapshots.isEmpty()?null:snapshots.get(snapshots.size()-1);
        boolean completed=task.completed;
        String status="";
        if(visible && completed && !stored.get(stored.size()-1).report.sha().equals(merge.path("sha").asText()))
            status="当前版本待核对";
        if(!status.isEmpty() && data.db.queryForObject("""
            select count(*) from delivery_task where project=? and repository=? and ticket=? and mr=? and environment=?
            and cancellation_reason is null and configuration=? and id<>? and target_sha=? and exists(select 1 from delivery_task_snapshot s where s.task=delivery_task.id)
            """,Integer.class,project,t.repository(),t.issue(),t.mr(),t.environment(),t.configuration(),task.id,merge.path("sha").asText())>0)
            status="新版已有核对任务";
        return new View(task.id,task.creator,task.owner,completed,task.reading(account,visible,latest),
            active && membership.creator().equals(account),
            task.canCancel(account,membership.creator()),status,events(task),snapshots,
            task.status(),visible?t:null,null,visible && !snapshots.isEmpty()?snapshots.get(snapshots.size()-1).sha:null,
            visible?access.id():null,merges);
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
    private List<SelectedMerge> readableMerges(String project,String account,List<MergeRequestId> picks) {
        var sources=new HashMap<Long,RepositorySync.Access>();
        var result=new ArrayList<SelectedMerge>();
        for(var pick:picks) {
            var access=sources.computeIfAbsent(pick.repositoryId,n->sync.verified(project,account,n));
            if(access==null) continue;
            var merge=sync.git.optional(access.token(),GitLab.mr(access.repository(),pick.mr));
            if(!pick.matches(merge)) continue;
            result.add(new SelectedMerge(access.id(),access.repository(),pick.mr));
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
