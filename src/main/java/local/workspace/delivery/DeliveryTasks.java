package local.workspace.delivery;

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
    record TaskInput(int issue,int mr,String environment,String sha,String configuration,int version) {}
    record Confirmation(int revision,String sha) {}
    record Transfer(String account) {}
    record Cancellation(String reason) {}
    enum Status { DRAFT, IN_PROGRESS, COMPLETED, CANCELLED }
    record Start(int version) {}
    record Task(String id,Target target,String creator,String owner,boolean completed,Integer draftVersion,String sha,String cancellationReason) {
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
    record Event(String action,String actor,String assignee,String at,String reason) {}
    record Citation(String url,String quote,String digest) {
        Citation(String url,String quote) {this(url,quote,EvidenceSearch.digest(url+"\n"+quote));}
    }
    record Row(String scenario,String approval,String implementation,String test,String todo,List<Citation> evidence) {}
    record Snapshot(int revision,String at,String sha,String environment,String configuration,List<Row> items,List<Citation> release,
                    List<Citation> deployment,boolean verified) {}
    record View(String id,String creator,String owner,boolean completed,boolean canComplete,boolean canTransfer,boolean canCancel,
                String versionStatus,List<Event> history,List<Snapshot> snapshots,
                Status status,Target target,Integer draftVersion,String sha) {}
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
        var open=data.db.query("select project,id from delivery_task where completed=false and draft_version is null and cancellation_reason is null",(r,i)->List.of(r.getString(1),r.getString(2)));
        for(var row:open) {
            try {
                runs.execute("scheduled-refresh",null,()->data.tx.execute(tx->{
                    var task=task(row.get(0),row.get(1));
                    if(task.status()==Status.IN_PROGRESS && member(row.get(0),task.owner)) report(row.get(0),task,task.owner,true,null);
                    return null;
                }));
            } catch(ResponseStatusException ex) {
                // Preserve the last verified revision while the member or GitLab is unavailable.
            }
        }
    }
    record AnswerRef(String task,int revision,String versionStatus,List<Source> deployments) {}
    List<AnswerRef> lookup(String project,String account,ProjectEvidence.Scope scope) {
        Set<Integer> scopedMrs=null;
        if((scope.branch()!=null && !scope.branch().isBlank()) || (scope.business()!=null && !scope.business().isBlank())) {
            var sources=evidence.sources(project,account,Instant.now(),null);
            scopedMrs=new HashSet<>();
            for(var doc:evidence.scoped(project,sources,scope)) scopedMrs.add(doc.ref().mr());
        }
        var matching=scopedMrs;
        var result=new ArrayList<AnswerRef>();
        var ids=data.db.queryForList("select id from delivery_task where project=? and draft_version is null and cancellation_reason is null order by id",String.class,project);
        for(String id:ids) data.tx.executeWithoutResult(tx->{
            var task=task(project,id);
            if(task.status()==Status.CANCELLED) return;
            if(matching!=null && !matching.contains(task.target.mr())) return;
            if(scope.issue()!=null && scope.issue()!=task.target.issue() || scope.mr()!=null && scope.mr()!=task.target.mr()) return;
            var view=report(project,task,account,true,null);
            if(!view.snapshots.isEmpty()) {
                var snapshot=view.snapshots.get(view.snapshots.size()-1);
                var access=sync.access(project,account);
                if(access!=null && task.target.repository().equals(access.repository()))
                    result.add(new AnswerRef(id,snapshot.revision,view.versionStatus,investigation.deployments(task.target,access.token(),snapshot.sha)));
            }
        });
        return result;
    }
    record ReleaseAnswer(String text,List<Citation> sources) {}
    ReleaseAnswer answer(String project,String account,List<AnswerRef> refs) {
        var lines=new ArrayList<String>();
        var sources=new LinkedHashSet<Citation>();
        for(var ref:refs) data.tx.executeWithoutResult(tx->{
            var task=task(project,ref.task);
            var view=report(project,task,account,false,null);
            if(view.snapshots.isEmpty()) return;
            var access=sync.access(project,account);
            var reader=new Reader(project,account,access!=null && task.target.repository().equals(access.repository())?access:null);
            for(var s:view.snapshots) if(s.revision==ref.revision) {
                if(task.status()==Status.CANCELLED) lines.add("已取消 · 以下为取消前的核对记录");
                lines.add(s.environment+" · "+s.sha);
                if(!ref.versionStatus.isEmpty()) lines.add(ref.versionStatus);
                if(!s.release.isEmpty()) lines.add("负责人已同意上线");
                var deployments=reader.citations(ref.deployments);
                lines.add(deployments.isEmpty()?"实际部署待确认":"已上线");
                sources.addAll(s.release);sources.addAll(deployments);
                for(var item:s.items) {
                    lines.add(item.scenario+" · "+item.implementation+" · "+item.test+" "+item.todo);
                    sources.addAll(item.evidence);
                }
            }
        });
        return new ReleaseAnswer(lines.isEmpty()?"目前没有可核实的交付依据。":String.join("\n",lines),List.copyOf(sources));
    }
    private Task task(String project,String id) {
        return data.db.query("select * from delivery_task where project=? and id=? for update",(r,i)->
            new Task(id,new Target(r.getString("repository"),r.getInt("ticket"),r.getInt("mr"),r.getString("environment"),r.getString("configuration")),
                r.getString("creator"),r.getString("owner_account"),r.getBoolean("completed"),r.getObject("draft_version",Integer.class),r.getString("target_sha"),r.getString("cancellation_reason")),project,id).stream()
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
    @PostMapping("/drafts")
    View draft(@PathVariable String project,@RequestBody TaskInput input,HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        validate(input.issue,input.mr,input.sha);
        return runs.execute("draft",response,()->data.tx.execute(tx->{
            var access=sync.access(project,account);
            if(access==null) throw new ResponseStatusException(CONFLICT);
            String id=UUID.randomUUID().toString();
            data.db.update("""
                insert into delivery_task(id,project,repository,ticket,mr,environment,creator,owner_account,configuration,target_sha,draft_version)
                values(?,?,?,?,?,?,?,?,?,?,1)
                """,id,project,access.repository(),input.issue,input.mr,field(input.environment),account,account,
                field(input.configuration),input.sha);
            event(id,"创建草稿",account,account);
            return savedDraft(project,id,account);
        }));
    }
    @PutMapping("/{id}/draft")
    View edit(@PathVariable String project,@PathVariable String id,@RequestBody TaskInput input,HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        return runs.execute("edit-draft",response,()->data.tx.execute(tx->{
            var task=task(project,id);
            task.requireDraft(account,input.version);
            validate(task.target.issue(),input.mr,input.sha);
            data.db.update("""
                update delivery_task set mr=?,environment=?,configuration=?,target_sha=?,draft_version=draft_version+1
                where id=?
                """,input.mr,field(input.environment),field(input.configuration),input.sha,id);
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
            var draft=task(project,id);
            draft.requireDraft(account,input.version);
            if(draft.target.mr()==0 || draft.target.environment().isBlank()) throw new ResponseStatusException(CONFLICT);
            // This row stays locked until the first report and the state change commit together.
            data.db.update("update delivery_task set draft_version=null where id=?",id);
            event(id,"开始核对",account,account);
            return report(project,task(project,id),account,true,draft.sha);
        }));
    }
    @PostMapping View create(@PathVariable String project,@RequestBody TaskInput input,HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        if(input.issue<=0 || input.mr<=0 || input.environment==null || input.environment.isBlank() || input.environment.length()>120 || (input.configuration!=null && input.configuration.length()>120))
            throw new ResponseStatusException(BAD_REQUEST);
        return runs.execute("create",response,()->data.tx.execute(tx->{
            var access=sync.access(project,account);
            if(access==null) throw new ResponseStatusException(CONFLICT,"请先连接 GitLab");
            String id=UUID.randomUUID().toString();
            data.db.update("""
                insert into delivery_task(id,project,repository,ticket,mr,environment,creator,owner_account,configuration)
                values(?,?,?,?,?,?,?,?,?)
                """,id,project,access.repository(),input.issue,input.mr,input.environment.strip(),account,account,input.configuration==null?"":input.configuration.strip());
            event(id,"创建",account,account);
            return report(project,task(project,id),account,true,input.sha);
        }));
    }
    @GetMapping("/{id}") View detail(@PathVariable String project,@PathVariable String id,HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        return runs.execute("detail",response,()->data.tx.execute(tx->{var task=task(project,id);return report(project,task,account,true,null);}));
    }
    @PostMapping("/{id}/complete") View complete(@PathVariable String project,@PathVariable String id,@RequestBody(required=false) Confirmation confirmation,HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(project,account);
        return runs.execute("complete",response,()->{
            var confirmed=data.tx.execute(tx->{
                var task=task(project,id);
                if(!task.owner.equals(account)) throw new ResponseStatusException(FORBIDDEN);
                if(task.status()!=Status.IN_PROGRESS) throw new ResponseStatusException(CONFLICT);
                if(!sync.reconcileForCompletion(project,account)) throw new ResponseStatusException(CONFLICT,"无法核实当前批准记录");
                var view=report(project,task,account,true,null);
                if(!view.canComplete || confirmation==null) return null;
                var latest=view.snapshots.get(view.snapshots.size()-1);
                if(confirmation.revision!=latest.revision || !latest.sha.equals(confirmation.sha))
                    return null;
                data.db.update("update delivery_task set completed=true where id=?",task.id);
                event(task.id,"完成",account,account);
                return report(project,task(project,id),account,false,null);
            });
            // Retain the newer evidence even when the confirmation is stale.
            if(confirmed==null) throw new ResponseStatusException(CONFLICT,"请先核实当前报告");
            return confirmed;
        });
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
    @PostMapping("/{id}/transfer") View transfer(@PathVariable String project,@PathVariable String id,@RequestBody Transfer input,HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.owner(project,account);
        return runs.execute("transfer",response,()->data.tx.execute(tx->{
            var task=task(project,id);
            if(task.status()!=Status.IN_PROGRESS || member(project,task.owner)) throw new ResponseStatusException(CONFLICT);
            if(!member(project,input.account)) throw new ResponseStatusException(BAD_REQUEST);
            data.db.update("update delivery_task set owner_account=? where id=?",input.account,id);
            event(id,"转交",account,input.account);
            return report(project,task(project,id),account,false,null);
        }));
    }
    private View report(String project,Task task,String account,boolean refresh,String selected) {
        var membership=projects.require(project,account);
        if(!member(project,account)) throw new ResponseStatusException(NOT_FOUND);
        try {
            return readableReport(project,task,account,membership,refresh,selected);
        } catch(ResponseStatusException failure) {
            // Cancellation is local. If GitLab is unavailable, expose only the project event history.
            if(task.status()!=Status.CANCELLED || !failure.getStatusCode().is5xxServerError()) throw failure;
            return new View(task.id,task.creator,task.owner,false,false,false,false,"",events(task),List.of(),
                Status.CANCELLED,null,null,null);
        }
    }
    private View readableReport(String project,Task task,String account,PrivateProjects.Project membership,boolean refresh,String selected) {
        var t=task.target;
        var access=sync.access(project,account);
        var reader=new Reader(project,account,access!=null && access.repository().equals(t.repository())?access:null);
        var issue=reader.read(issuePath(t));
        var merge=t.mr()==0?null:reader.read(GitLab.mr(t.repository(),t.mr()));
        boolean readableIssue=issue!=null && issue.path("iid").asInt()==t.issue();
        boolean visible=readableIssue && (t.mr()==0 || merge!=null && merge.path("iid").asInt()==t.mr());
        if(task.status()==Status.DRAFT) {
            Target editable=visible?t:null;
            if(!visible && readableIssue && task.owner.equals(account))
                editable=new Target(t.repository(),t.issue(),0,t.environment(),t.configuration());
            return new View(task.id,task.creator,task.owner,false,false,false,false,"",events(task),List.of(),
                Status.DRAFT,editable,task.draftVersion,visible?task.sha:null);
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
                current=investigation.investigate(project,account,t,access,issue,merge,selected,prev);
                data.db.update("update delivery_task set observed_head=?,target_sha=? where id=?",head,current.sha(),task.id);
            } else {
                current=investigation.refreshTests(t,access.token(),issue,prev);
            }
            if(!current.equals(prev)) {
                var entry=new Stored(stored.size()+1,Instant.now().toString(),current);
                data.db.update("insert into delivery_task_snapshot(task,revision,recorded,report) values(?,?,?,?)",
                    task.id,entry.revision,entry.at,sync.encode(current));
                stored.add(entry);
            }
        }
        var snapshots=visible?stored.stream().map(s->project(s,t,reader)).toList():List.<Snapshot>of();
        boolean verified=!snapshots.isEmpty() && snapshots.get(snapshots.size()-1).verified;
        boolean canComplete=active && task.owner.equals(account) && verified;
        boolean completed=task.completed;
        String status="";
        if(visible && completed && !stored.get(stored.size()-1).report.sha().equals(merge.path("sha").asText()))
            status="当前版本待核对";
        if(!status.isEmpty() && data.db.queryForObject("""
            select count(*) from delivery_task where project=? and repository=? and ticket=? and mr=? and environment=?
            and cancellation_reason is null and configuration=? and id<>? and target_sha=? and exists(select 1 from delivery_task_snapshot s where s.task=delivery_task.id)
            """,Integer.class,project,t.repository(),t.issue(),t.mr(),t.environment(),t.configuration(),task.id,merge.path("sha").asText())>0)
            status="新版已有核对任务";
        return new View(task.id,task.creator,task.owner,completed,canComplete,
            active && membership.creator().equals(account) && !member(project,task.owner),
            task.canCancel(account,membership.creator()),status,events(task),snapshots,
            task.status(),visible?t:null,null,visible && !snapshots.isEmpty()?snapshots.get(snapshots.size()-1).sha:null);
    }
    private List<Event> events(Task task) {
        return data.db.query("select action,actor,assignee,occurred from delivery_task_event where task=? order by seq",
            (r,i)->new Event(r.getString(1),r.getString(2),r.getString(3),r.getString(4),
                "取消".equals(r.getString(1))?task.cancellationReason:null),task.id);
    }
    private class Reader {
        final RepositorySync.Access access;
        final Map<String,Optional<JsonNode>> cache=new HashMap<>();
        final String project,account;
        List<ApprovalHistory.Document> approvals;
        Reader(String project,String account,RepositorySync.Access access) {this.project=project;this.account=account;this.access=access;}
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
            var live=read(source.endpoint());
            if(live==null) return false;
            if(source.approval()!=null) {
                if(approvals==null) approvals=investigation.readableApprovals(project,account);
                if(!investigation.readable(source.approval(),approvals)) return false;
            }
            if(source.endpoint().matches(".*/notes/[0-9]+")) return source.quote().equals(live.path("body").asText().strip());
            return true;
        }
        List<Citation> citations(List<Source> sources) {
            return sources.stream().filter(this::allows).map(s->new Citation(s.url(),s.quote())).toList();
        }
    }
    private Snapshot project(Stored stored,Target t,Reader reader) {
        var report=stored.report;
        var rows=new ArrayList<Row>();
        boolean verified=!report.items().isEmpty();
        for(var item:report.items()) {
            if(!item.approvals().stream().allMatch(reader::allows)) {verified=false;continue;}
            var citations=new ArrayList<>(reader.citations(item.approvals()));
            String implementation="无法确定";
            if(reader.allows(item.implementation())) {
                implementation=item.code();
                citations.add(new Citation(item.implementation().url(),item.implementation().quote()));
            }
            var outcomes=new HashSet<String>();
            var investigated=report.acceptance().getOrDefault(item.scenario(),List.of());
            boolean hiddenFailure=false;
            var corrected=new HashSet<String>();
            for(var test:report.tests()) {
                if(test.scenario().equals(item.scenario()) && test.matches(t,report.sha()) &&
                    test.outcome().equals("pass") && reader.allows(test.source()) && reader.allows(test.log())) {
                    corrected.add(test.corrects());citations.add(new Citation(test.log().url(),test.log().quote()));
                }
            }
            for(var test:report.tests()) {
                if(!test.scenario().equals(item.scenario()) || !test.matches(t,report.sha())) continue;
                if(reader.allows(test.source()) && investigated.contains(test.key())) {
                    citations.add(new Citation(test.source().url(),test.source().quote()));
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
            verified &= todo.isEmpty() && !hiddenFailure;
            rows.add(new Row(item.scenario(),item.gate(),implementation,test,todo,citations));
        }
        return new Snapshot(stored.revision,stored.at,report.sha(),t.environment(),t.configuration(),rows,reader.citations(report.releases()),
            reader.citations(report.deployments()),verified);
    }
}
