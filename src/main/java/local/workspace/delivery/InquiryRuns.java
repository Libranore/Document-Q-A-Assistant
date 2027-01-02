package local.workspace.delivery;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.core.type.TypeReference;
import java.time.Instant;
import local.workspace.ModelTrace;
import java.util.*;
import java.util.concurrent.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;
import static local.workspace.delivery.ApprovalHistory.*;
import static local.workspace.delivery.DecisionInquiry.*;
import static org.springframework.http.HttpStatus.*;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class InquiryRuns {
    private enum Phase {
        SOURCES("检索可读原文",""), PLAN("核对问题范围并生成回答","已检索可读原文"),
        VERIFY("核验回答及引用","已核对问题范围"), DONE("","已核验回答及引用");
        final String pending,completed;
        Phase(String pending,String completed) {this.pending=pending;this.completed=completed;}
        String code() {return name().toLowerCase(Locale.ROOT);}
        static Phase read(String code) {return valueOf(code.toUpperCase(Locale.ROOT));}
    }
    record Progress(String status,String reason,String pending,int calls,long waitMs,List<String> completed,
                    @JsonInclude(JsonInclude.Include.NON_NULL) String checkpoint) {}
    record Entry(String id,String question) {}
    private record Checkpoint(String question,Instant at,String phase,String timeScope,int retries,Investigation result,String revision,long due) {}
    private final long leaseMs;
    private final DeliveryDatabase data;
    private final PrivateProjects projects;
    private final RepositorySync sync;
    private final ProjectEvidence evidence;
    private final CandidateSearch search;
    private final ApprovalHistory history;
    private final DecisionInquiry worker;
    private final DeepInvestigation deep;
    private final DeepEvidence evidenceVersion;
    static final String INVALID="范围、权限或证据已变化，请重新核对并新开问答";
    private final AnswerDetails details;
    private final int budget;
    private final ModelTrace traces;
    InquiryRuns(AnswerDetails details,DeliveryDatabase data,PrivateProjects projects,RepositorySync sync,ProjectEvidence evidence,
                CandidateSearch search,ApprovalHistory history,DecisionInquiry worker,ModelTrace traces,DeepInvestigation deep,DeepEvidence evidenceVersion,
                @Value("${delivery.inquiry-step-budget:3}") int budget,
                @Value("${delivery.inquiry-lease-ms:90000}") long leaseMs) {
        if(leaseMs<1000) throw new IllegalArgumentException("delivery.inquiry-lease-ms must be at least 1000");
        this.details=details;
        this.traces=traces; this.deep=deep; this.evidenceVersion=evidenceVersion;
        this.leaseMs=leaseMs;
        if(budget<1) throw new IllegalArgumentException("delivery.inquiry-step-budget must be positive");
        this.data=data;this.projects=projects;this.sync=sync;this.evidence=evidence;
        this.search=search;this.history=history;this.worker=worker;this.budget=budget;
    }
    // Serialize attachment, retry and removal before taking an individual run lease.
    void guardParent(String project,String account,String parent) {
        if(parent==null) return;
        projects.require(project,account);
        data.db.queryForObject("select id from delivery_project where id=? for update",String.class,project);
        projects.require(project,account);
        if(data.db.queryForList("select id from delivery_chat where id=? and project=? and account=?",
                String.class,parent,project,account).isEmpty()) throw new ResponseStatusException(NOT_FOUND);
    }

    List<String> remove(String project,String account,String key) {
        var deleted=new LinkedHashSet<String>();
        var leases=new ArrayList<String>();
        data.tx.executeWithoutResult(tx->{
            guardParent(project,account,key);
            var edges=new HashMap<String,List<String>>();
            var owned=new HashSet<String>();
            data.db.query("select id,payload from delivery_chat where project=? and account=?", r->{
                owned.add(r.getString(1));
                var node=sync.decode(r.getString(2),new TypeReference<com.fasterxml.jackson.databind.JsonNode>(){});
                var parent=node.path("followUp").path("previousId").asText(null);
                if(parent!=null) {
                    edges.computeIfAbsent(parent,k->new ArrayList<>()).add(r.getString(1));
                    edges.computeIfAbsent(r.getString(1),k->new ArrayList<>()).add(parent);
                }
            },project,account);
            var queue=new ArrayDeque<String>();
            queue.add(key);
            while(!queue.isEmpty()) {
                String id=queue.remove();
                if(!owned.contains(id) || !deleted.add(id)) continue;
                queue.addAll(edges.getOrDefault(id,List.of()));
                data.db.queryForList("select lease from delivery_inquiry where chat=? for update",String.class,id)
                    .stream().filter(Objects::nonNull).forEach(leases::add);
                retainRetryUsage(id);
                data.db.update("delete from delivery_inquiry_event where chat=?",id);
                data.db.update("delete from delivery_inquiry where chat=?",id);
                data.db.update("delete from delivery_personal_citation where chat=?",id);
                data.db.update("delete from delivery_chat where id=? and project=? and account=?",id,project,account);
            }
        });
        leases.forEach(worker::stop);
        return List.copyOf(deleted);
    }

    // Older traces inferred manual retries from the parent event. Preserve only the
    // fact of the retry before removing that event in the same transaction.
    private void retainRetryUsage(String parent) {
        data.db.query("""
            select t.turn_id,t.payload from model_trace t join delivery_inquiry_event e on e.payload=t.turn_id
            where e.chat=? and e.event_id='retry' and t.owner_digest is not null
            """,row->{
            String payload=row.getString(2);
            var trace=sync.decode(payload,new TypeReference<com.fasterxml.jackson.databind.node.ObjectNode>(){});
            if(trace.path("manualRetry").asBoolean()) return;
            trace.put("manualRetry",true);
            data.db.update("update model_trace set payload=? where turn_id=? and payload=?",
                sync.encode(trace),row.getString(1),payload);
        },parent);
    }

    String create(String project,String account,String question,Instant at,ProjectEvidence.Scope scope,FollowUp followUp,boolean background,boolean partial,String depth,String detail,boolean prepare) {
        String key=UUID.randomUUID().toString();
        var plan=new Plan("",EvidenceSearch.environment(followUp.query()),followUp.reason()?"reason":"decision");
        var initial=new Investigation(plan,new Answer("",List.of(),partial),scope,followUp,depth);
        data.tx.executeWithoutResult(tx->{
            guardParent(project,account,followUp.previousId());
            data.db.update("insert into delivery_chat values(?,?,?,?,?,?)",key,project,account,question,at.toString(),sync.encode(initial));
            details.remember(key,detail);
            data.db.update("insert into delivery_inquiry(chat,time_scope,phase,status,reason,evidence_revision) values(?,?,'sources',?,?,?)",
                key,followUp.historical()?at.toString():"current",prepare?"confirmation":background?"waiting":"paused",
                prepare?"待确认调查范围和开销，尚未开始执行。"+deep.budget(budget):"等待查证",
                "deep".equals(depth)?evidenceVersion.revision(project,account,scope):null);
        });
        return key;
    }
    private boolean changed(String project,String account,Checkpoint checkpoint) {
        return "deep".equals(checkpoint.result.depth()) &&
            !evidenceVersion.revision(project,account,checkpoint.result.scope()).equals(checkpoint.revision);
    }

    private void invalidate(String key,String token) {
        data.db.update("""
            update delivery_inquiry set status='invalid',lease=null,reason=?
            where chat=? and lease=? and due>?
            """,INVALID,key,token,now());
    }

    private static String decision(String key,long due) {
        return EvidenceSearch.digest(key+"/"+due);
    }

    void confirm(String project,String account,String key,String state,boolean quick,String expected) {
        projects.require(project,account);
        if(quick && !"confirmation".equals(state)) throw new ResponseStatusException(CONFLICT);
        var checkpoint=loadCheckpoint(key,project,account);
        // A previous approval cannot authorize a second call after a lost reply or expired lease.
        if("paused".equals(state) && !decision(key,checkpoint.due).equals(expected))
            throw new ResponseStatusException(PRECONDITION_REQUIRED,"请重新核对中断后的查证范围");
        if(changed(project,account,checkpoint) ||
                !evidenceVersion.current(project,account,checkpoint.result.scope(),checkpoint.result.answer().citations())) {
            data.db.update("""
                update delivery_inquiry set status='invalid',lease=null,reason=?
                where chat=? and due=? and (status in ('confirmation','paused') or (status='running' and due<=?))
                """,INVALID,key,checkpoint.due,now());
            throw new ResponseStatusException(CONFLICT,INVALID);
        }
        // A duplicate decision must not restart an already claimed step.
        data.tx.executeWithoutResult(tx->{
            int started=data.db.update("""
                update delivery_inquiry set status='waiting',reason='等待查证',due=0,lease=null
                where chat=? and due=? and (status=? or (?='paused' and status='running' and due<=?))
                and exists(select 1 from delivery_chat where id=chat and project=? and account=?)
                """,key,checkpoint.due,state,state,now(),project,account);
            if(started==1 && quick) {
                var original=checkpoint.result;
                var reduced=new Investigation(original.plan(),original.answer(),original.scope(),original.followUp(),"quick");
                data.db.update("update delivery_chat set payload=? where id=?",sync.encode(reduced),key);
            }
        });
    }
    void stop(String project,String account,String key) {
        String token = data.tx.execute(tx -> {
            projects.require(project,account);
            record State(String status, String lease) {}
            var current = data.db.query("""
                select status,lease from delivery_inquiry where chat=? and exists
                (select 1 from delivery_chat where id=chat and project=? and account=?) for update
                """,(r,i)->new State(r.getString(1),r.getString(2)),key,project,account)
                .stream().findFirst().orElseThrow(() -> new ResponseStatusException(NOT_FOUND));
            if ("stopped".equals(current.status)) return null;
            if (Set.of("complete","invalid").contains(current.status)) throw new ResponseStatusException(CONFLICT);
            data.db.update("""
                update delivery_inquiry set status='stopped',lease=null,reason='已停止，仅保留停止前的查证结果',
                wait_ms=wait_ms+case when waiting_since>0 then ?-waiting_since else 0 end,waiting_since=0
                where chat=?
                """,now(),key);
            return current.lease;
        });
        // Commit the fence before interrupting a local process. A remote worker loses the same lease.
        worker.stop(token);
    }

    String retry(String project,String account,String key) {
        return data.tx.execute(tx -> {
            guardParent(project,account,key);
            var ids = data.db.queryForList("""
                select chat from delivery_inquiry where chat=? and status='stopped' and exists
                (select 1 from delivery_chat where id=chat and project=? and account=?) for update
                """,String.class,key,project,account);
            if (ids.isEmpty()) throw new ResponseStatusException(CONFLICT);
            var existing = data.db.queryForList(
                "select payload from delivery_inquiry_event where chat=? and event_id='retry'",String.class,key);
            if (!existing.isEmpty()) return existing.get(0);
            var original = loadCheckpoint(key,project,account);
            if(changed(project,account,original)) throw new ResponseStatusException(CONFLICT,INVALID);
            var result = original.result;
            var old = result.followUp();
            var follow = new FollowUp(key,result.query(original.question),old == null ? "" : old.previousEnvironment(),
                old != null && old.reason(),!"current".equals(original.timeScope));
            var next = create(project,account,original.question,original.at,result.scope(),follow,true,result.answer().partial(),result.depth(),details.saved(key),false);
            data.db.update("insert into delivery_inquiry_event(chat,event_id,description,payload) values(?,'retry','',?)",key,next);
            return next;
        });
    }

    record Unfinished(String id,String question,String payload) {}
    List<Unfinished> unfinished(String project,String account) {
        return data.db.query("""
            select c.id,c.question,c.payload from delivery_chat c join delivery_inquiry r on r.chat=c.id
            where c.project=? and c.account=? and r.status not in ('complete','stopped','invalid') order by c.id
            """,(r,i)->new Unfinished(r.getString(1),r.getString(2),r.getString(3)),project,account);
    }
    private long now() {
        return data.db.queryForObject("select current_timestamp",java.sql.Timestamp.class).getTime();
    }
    Progress progress(String key) {
        long time=now();
        var completed=data.db.queryForList("select description from delivery_inquiry_event where chat=? and description<>'' order by event_id",String.class,key);
        return data.db.query("""
            select status,reason,phase,due,(select count(*) from delivery_inquiry_event where chat=r.chat and description='' and event_id<>'retry'),
                   wait_ms,waiting_since,evidence_revision from delivery_inquiry r where chat=?
            """,(r,i)->progress(r,time,completed,r.getString(8)==null?null:key),key).stream().findFirst().orElse(new Progress("complete","","",0,0,List.of(),null));
    }
    private Progress progress(java.sql.ResultSet r,long time,List<String> completed,String deepKey) throws java.sql.SQLException {
        boolean expired=r.getString(1).equals("running") && r.getLong(4)<=time;
        String pending=Set.of("stopped","invalid","confirmation").contains(r.getString(1))?"":Phase.read(r.getString(3)).pending;
        return new Progress(expired?"paused":r.getString(1),expired?"工作进程中断，租约已过期":r.getString(2),pending,r.getInt(5),
            r.getLong(6)+(r.getLong(7)==0?0:Math.max(0,time-r.getLong(7))),completed,
            deepKey!=null && (expired || "paused".equals(r.getString(1)))?decision(deepKey,r.getLong(4)):null);
    }

    record Activity(Instant at,Progress run,boolean partial,boolean deep,boolean retried) {}
    Map<String,Activity> activities(String project,String account) {
        long time=now();
        var rows=new HashMap<String,Activity>();
        data.db.query("""
            select r.status,r.reason,r.phase,r.due,
                (select count(*) from delivery_inquiry_event where chat=r.chat and description='' and event_id<>'retry'),
                r.wait_ms,r.waiting_since,c.id,c.payload,c.cutoff,
                exists(select 1 from delivery_inquiry_event where chat=c.id and event_id='retry'),e.description
            from delivery_inquiry r join delivery_chat c on c.id=r.chat
            left join delivery_inquiry_event e on e.chat=c.id and e.description<>''
            where c.project=? and c.account=? order by c.id,e.event_id
            """,r->{
                String key=r.getString(8);
                if(!rows.containsKey(key)) {
                    var tree=sync.decode(r.getString(9),new TypeReference<com.fasterxml.jackson.databind.JsonNode>(){});
                    var at=Instant.parse(tree.path("followUp").path("askedAt").asText(r.getString(10)));
                    rows.put(key,new Activity(at,progress(r,time,new ArrayList<>(),null),tree.path("answer").path("partial").asBoolean(),
                        "deep".equals(tree.path("depth").asText()),r.getBoolean(11)));
                }
                if(r.getString(12)!=null) rows.get(key).run.completed.add(r.getString(12));
            },project,account);
        return rows;
    }
    void advance(String project,String key,String account) {
        projects.require(project,account);
        if ("stopped".equals(progress(key).status())) return;
        String token=UUID.randomUUID().toString();
        var attempt=new Attempt(project,account,key,token);
        String outcome="interrupted";
        try {
            var initial=loadCheckpoint(key,project,account);
            var scope=initial.result.scope();
            if(DeepInvestigation.delivery(initial.result)) {
                if(attempt.claim().containsKey("skip")) return;
                attempt.trace.stage("deep-investigation");
                var findings=deep.investigate(project,account,scope,initial.result.plan().scope(),n->{
                    projects.require(project,account);
                    charge(key,token,n);
                },attempt::renew);
                attempt.trace.stage(findings.sha()==null?"deep-incomplete":"deep-tests");
                attempt.answer=new Answer("",List.of(),!findings.gap().isEmpty() || findings.tests().isEmpty());
                save(project,account,key,token,"done",new Investigation(initial.result.plan(),attempt.answer,
                    scope,initial.result.followUp(),"deep",findings));
                attempt.phase="done";
                outcome="complete";
                return;
            }
            boolean quick="quick".equals(initial.result.depth()) || QuickLookup.quick(initial.result.query(initial.question));
            var connection=quick || scope!=null && (scope.strict() || Objects.equals(scope.repositoryId(),0L))?null:sync.initialize(project,account);
            if(connection!=null && (connection.connected() || connection.gitlab()!=null && !connection.paused() && !connection.expired()
                    && connection.associated())) {
                String stopped=worker.investigate(project,account,token,attempt.trace,attempt::claim,attempt::renew,n->{
                    projects.require(project,account);
                    charge(key,token,n);
                },tool->{
                    attempt.renew();
                    var sources=evidence.questionSources(project,account,attempt.checkpoint.at,attempt.checkpoint.result.scope());
                    var answer=attempt.step(tool,sources);
                    return Map.of("localAnswer",tool.phase().equals("sources") && !sources.online(),"citations",answer.citations().stream().map(Reference::sha).toList());
                });
                if(stopped.isEmpty()) return;
                if(!stopped.equals(attempt.phase)) throw new WorkerStop("工作进程回报与检查点不符",0,0);
            } else {
                if(attempt.claim().containsKey("skip")) return;
                var sources=evidence.questionSources(project,account,attempt.checkpoint.at,attempt.checkpoint.result.scope());
                while(!attempt.phase.equals("done") && attempt.remaining>0)
                    attempt.step(new ToolStep(attempt.phase,attempt.phase.equals("plan")?"verify":"done",
                        attempt.checkpoint.result.plan()),sources);
            }
            if(!attempt.phase.equals("done")) {
                pause(key,token,"本轮查证预算已用完");
                outcome="budget";
            } else outcome="complete";
        } catch(WorkerStop stop) {
            outcome=stop.delay>0?"waiting":"paused";
            if(attempt.checkpoint==null) {
                data.db.update("""
                    update delivery_inquiry set status='paused',reason=?,wait_ms=wait_ms+case when waiting_since>0 then ?-waiting_since else 0 end,waiting_since=0
                    where chat=? and (status='paused' or (status='waiting' and due<=?))
                    """,stop.getMessage(),now(),key,now());
            } else if(stop.delay==0) pause(key,token,stop.getMessage());
            else {
                long since=now();
                data.db.update("""
                    update delivery_inquiry set status='waiting',reason=?,lease=null,due=?,waiting_since=?,retry_count=?
                    where chat=? and lease=? and due>?
                    """,stop.getMessage(),since+stop.delay,since,stop.retries,key,token,since);
            }
        } catch(ResponseStatusException e) {
            outcome=e.getStatusCode()==CONFLICT?"lease-lost":"interrupted";
            pause(key,token,e.getStatusCode()==SERVICE_UNAVAILABLE?"模型暂时不可用":"取材中断");
            if(e.getStatusCode()!=SERVICE_UNAVAILABLE && !"stopped".equals(progress(key).status())) throw e;
        } catch(RuntimeException e) {
            pause(key,token,"工作进程中断");
            throw e;
        } finally {
            if(attempt.checkpoint!=null) {
                var answer=attempt.answer;
                if ("stopped".equals(progress(key).status())) outcome="stopped";
                attempt.trace.finish(outcome,answer.partial() || !"done".equals(attempt.phase),
                    answer.citations().stream().map(sync::encode).toList());
            }
        }
    }
    private boolean acquire(String token,String key,long time) {
        return data.db.update("""
            update delivery_inquiry set lease=?,due=?,retry_count=case when status='waiting' then retry_count else 0 end,status='running',reason='',
                wait_ms=wait_ms+case when waiting_since>0 then ?-waiting_since else 0 end,waiting_since=0
            where chat=? and (status='paused' or (status in ('running','waiting') and due<=?))
            """,token,time+leaseMs,time,key,time)==1;
    }
    private Checkpoint loadCheckpoint(String key,String project,String account) {
        return data.db.queryForObject("""
                select question,cutoff,phase,time_scope,retry_count,payload,evidence_revision,due from delivery_chat join delivery_inquiry on chat=id
                where id=? and project=? and account=?
                """,(r,i)->new Checkpoint(r.getString(1),Instant.parse(r.getString(2)),r.getString(3),r.getString(4),r.getInt(5),
                    sync.decode(r.getString(6),new TypeReference<Investigation>(){}),r.getString(7),r.getLong(8)),key,project,account);
    }
    private class Attempt {
        final String project,account,key,token;
        Checkpoint checkpoint;
        final ModelTrace.Run trace;
        Answer answer;
        volatile String phase;
        int remaining=budget;
        Attempt(String project,String account,String key,String token) {
            trace=traces.begin("project",key,key).owner(account);
            this.project=project;this.account=account;this.key=key;this.token=token;
        }
        Map<String,Object> claim() {
            if(!acquire(token,key,now())) return Map.of("skip",true);
            checkpoint=loadCheckpoint(key,project,account);
            var follow=checkpoint.result.followUp();
            if(follow!=null && follow.previousId()!=null && Boolean.TRUE.equals(data.db.queryForObject("""
                select exists(select 1 from delivery_inquiry_event where chat=? and event_id='retry' and payload=?)
                """,Boolean.class,follow.previousId(),key))) trace.manualRetry();
            answer=checkpoint.result.answer();
            if(changed(project,account,checkpoint) || "deep".equals(checkpoint.result.depth()) &&
                    !evidenceVersion.current(project,account,checkpoint.result.scope(),answer.citations())) {
                invalidate(key,token);
                return Map.of("skip",true);
            }
            phase=checkpoint.phase;
            var plan=checkpoint.result.plan();
            return Map.of("question",checkpoint.result.query(checkpoint.question),"modelRetries",checkpoint.retries,"phase",phase,"remaining",budget,
                "topic",plan.topic(),"scope",plan.scope(),"intent",plan.intent(),"heartbeatMs",leaseMs/3);
        }
        void renew() {
            if("done".equals(phase)) return;
            long time=now();
            if(data.db.update("update delivery_inquiry set due=? where chat=? and lease=? and due>?",time+leaseMs,key,token,time)!=1)
                throw new ResponseStatusException(CONFLICT,"查证租约已过期");
        }
        Answer step(ToolStep tool,ProjectEvidence.Sources sources) {
            renew();
            var follow=checkpoint.result.followUp();
            String query=checkpoint.result.query(checkpoint.question);
            var proposed=tool.plan();
            String explicit=EvidenceSearch.environment(query);
            String intent=follow!=null && follow.reason()?"reason":proposed.intent();
            if(intent.equals("code") && !query.matches("(?is).*(代码|提交|实现|commit|sha|diff).*")) intent="decision";
            Plan plan=new Plan(proposed.topic(),explicit.isBlank()?proposed.scope():explicit,intent);
            if(!phase.equals(tool.phase()) || remaining<=0) throw new WorkerStop("工作进程回报与检查点不符",0,0);
            var scope=checkpoint.result.scope();
            var scoped=evidence.scoped(project,sources,scope);
            var ranked=search.rank(query,plan,scoped,
                new CandidateSearch.Scope(project,account,checkpoint.timeScope,sources.online(),scope),true,
                ()->evidence.recheckRanked(project,account,sources));
            if(ranked.metrics().hit()) trace.stage("candidate-cache-hit");
            var hits=ranked.hits();
            boolean quick="quick".equals(checkpoint.result.depth()) || QuickLookup.quick(query);
            if(quick) trace.stage("quick-lookup");
            boolean partial=phase.equals("sources") && sources.online() && !quick;
            Answer answer=partial?new Answer("",hits.stream().limit(1).map(h->h.document().ref()).toList()):
                history.investigate(query,plan,hits,checkpoint.at,scope,checkpoint.result.depth());
            String notice=ranked.notice().isBlank()?this.answer.keywordNotice():ranked.notice();
            if(ranked.reranked()) trace.stage("local-rerank");
            for(String route:ranked.coverage().keySet()) trace.stage(route+"-incomplete");
            answer=new Answer(answer.text(),answer.citations(),sources.partial() || this.answer.partial(),notice);
            Phase next=Phase.read(tool.next());
            if(partial && next==Phase.DONE) throw new WorkerStop("原文仍待核验",0,0);
            phase=phase.equals("sources") && !sources.online()?"done":next.code();
            save(project,account,key,token,phase,new Investigation(plan,answer,scope,follow,checkpoint.result.depth()));
            this.answer=answer;
            FeedbackCoverage.capture(trace,scope,sources.documents(),scoped,ranked,answer.citations());
            trace.stage(tool.phase());
            remaining--;
            return answer;
        }
    }
    private void charge(String key,String token,int attempt) {
        data.tx.executeWithoutResult(tx->{
            long time=now();
            if(data.db.update("update delivery_inquiry set due=? where chat=? and lease=? and due>?",
                time+leaseMs,key,token,time)!=1) throw new ResponseStatusException(CONFLICT);
            data.db.update("insert into delivery_inquiry_event(chat,event_id,description) values(?,?,'') on conflict do nothing",key,token+"-"+attempt);
        });
    }
    private record Waiting(String project,String chat,String account) {}
    // Keep subscription updates and cancellation responsive while a model call blocks.
    private final ExecutorService background = Executors.newSingleThreadExecutor();
    private final Set<String> scheduled = ConcurrentHashMap.newKeySet();

    @jakarta.annotation.PreDestroy
    void shutdown() { background.shutdownNow(); }

    @org.springframework.scheduling.annotation.Scheduled(fixedDelay=500)
    void continueWaiting() {
        var ready=data.db.query("""
            select project,chat,account from delivery_inquiry join delivery_chat on chat=id
            where status='waiting' and due<=? order by due limit 8
            """,(r,i)->new Waiting(r.getString(1),r.getString(2),r.getString(3)),now());
        for(var entry:ready) {
            if (scheduled.size() >= 8 || !scheduled.add(entry.chat)) continue;
            background.execute(() -> {
                try { advance(entry.project,entry.chat,entry.account); }
                catch (ResponseStatusException ex) {
                    if(ex.getStatusCode()==NOT_FOUND)
                        data.db.update("""
                            update delivery_inquiry set status='paused',reason='项目权限已变更',
                              wait_ms=wait_ms+case when waiting_since>0 then ?-waiting_since else 0 end,waiting_since=0
                            where chat=? and status='waiting'
                            """,now(),entry.chat);
                } finally { scheduled.remove(entry.chat); }
            });
        }
    }
    private void pause(String key,String token,String reason) {
        data.db.update("update delivery_inquiry set status='paused',reason=?,lease=null where chat=? and lease=? and due>?",reason,key,token,now());
    }
    private void save(String project,String account,String key,String token,String phase,Investigation result) {
        if("deep".equals(result.depth()) && !evidenceVersion.current(project,account,result.scope(),result.answer().citations())) {
            invalidate(key,token);
            return;
        }
        data.tx.executeWithoutResult(tx->{
            projects.require(project,account);
            if("deep".equals(result.depth()) && changed(project,account,loadCheckpoint(key,project,account))) {
                invalidate(key,token);
                return;
            }
            boolean done=phase.equals("done");
            long time=now();
            if(data.db.update("""
                update delivery_inquiry set phase=?,status=?,lease=?,due=? where chat=? and lease=? and due>?
                """,phase,done?"complete":"running",done?null:token,time+leaseMs,key,token,time)!=1)
                throw new ResponseStatusException(CONFLICT,"查证租约已过期");
            var completed=Phase.read(phase);
            String payload=sync.encode(result);
            data.db.update("insert into delivery_inquiry_event(chat,event_id,description,payload) values(?,?,?,?) on conflict do nothing",
                key,Integer.toString(completed.ordinal()),completed.completed,payload);
            data.db.update("update delivery_chat set payload=? where id=?",payload,key);
            data.db.update("delete from delivery_personal_citation where chat=?",key);
            for(var ref:result.answer().citations().stream().filter(r->r.kind()==SourceKind.PERSONAL).distinct()
                    .sorted(Comparator.comparing(Reference::blob)).toList()) {
                UUID manual=UUID.fromString(ref.blob());
                data.db.queryForObject("select id from project_manual where id=? and owner=? for update",UUID.class,manual,account);
                var versions=data.db.queryForList("select id from manual_version where project_id=? and version_number=?",UUID.class,manual,ref.sourceNumber());
                if(versions.isEmpty()) throw new ResponseStatusException(CONFLICT);
                data.db.update("insert into delivery_personal_citation values(?,?) on conflict do nothing",key,versions.get(0));
            }
        });
    }
}
