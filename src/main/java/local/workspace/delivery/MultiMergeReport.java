package local.workspace.delivery;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import java.time.Instant;
import local.workspace.delivery.DeliveryTasks.Reader;
import java.util.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;
import static local.workspace.delivery.DeliveryTasks.*;
import static local.workspace.delivery.TaskInvestigation.*;

record MultiMergeReport(DeliveryTasks tasks,DeliveryDatabase data,RepositorySync sync,
                        TaskInvestigation investigation,Reader ticket) {
    record Review(String status,Source proof,List<Source> discussions,List<Source> suggestions) {}
    record Part(SelectedMerge merge,Report report,Review review,List<String> scenarios) {
        TestedVersion version() {return new TestedVersion(merge.repositoryId(),merge.mr(),report.sha());}

        Part relevantTests(Target target,Map<String,Set<TestedVersion>> expected,Reader reader,Set<TestResult> knownFailures) {
            var tests=report.tests().stream().filter(test->{
                // Retain observed failures across a version change and a possible rollback.
                // A correction must survive the same rollback as the failure. Projection rechecks its trace.
                if(knownFailures.contains(test) || test.log()!=null && test.corrects()!=null) return true;
                if(test.versions().isEmpty())
                    return scenarios.contains(test.scenario()) && test.matches(target,report.sha());
                if(!test.applies(target) || !test.matches(expected.getOrDefault(test.scenario(),Set.of()))) return false;
                if(!test.sha().isEmpty() && !test.sha().equals(report.sha())) return false;
                // Losing the original record cannot resolve a known failure.
                return test.outcome().equals("fail") || reader.allows(test.source());
            }).toList();
            return new Part(merge,new Report(report.sha(),report.items(),tests,report.releases(),report.deployments(),
                report.acceptance()),review,scenarios);
        }
    }
    record Revision(int number,String at,List<Part> parts) {}

    List<Snapshot> snapshots(Task task,List<SelectedMerge> merges,JsonNode issue,boolean refresh) {
        var revisions=new ArrayList<>(data.db.query("select revision,recorded,report from delivery_task_snapshot where task=? order by revision",
            (r,i)->new Revision(r.getInt(1),r.getString(2),sync.decode(r.getString(3),new TypeReference<List<Part>>(){})),task.id()));
        var readers=new LinkedHashMap<SelectedMerge,Reader>();
        for(var merge:merges) {
            var access=sync.access(ticket.project,ticket.account,merge.repositoryId());
            if(access==null || !merge.repository().equals(access.repository())) throw new ResponseStatusException(NOT_FOUND);
            var reader=tasks.new Reader(ticket.project,ticket.account,access);
            if(ticket.access!=null) reader.ticketReader=ticket;
            readers.put(merge,reader);
        }
        var target=ticket.access==null?task.target():task.target().at(ticket.access.repository());
        if(refresh) {
            var prior=revisions.isEmpty()?List.<Part>of():revisions.get(revisions.size()-1).parts;
            var recorded=revisions.stream().flatMap(r->r.parts.stream()).map(Part::merge).distinct().toList();
            var parts=inspect(target,issue,readers,prior,recorded);
            if(!parts.equals(prior)) {
                var next=new Revision(revisions.size()+1,Instant.now().toString(),parts);
                data.db.update("insert into delivery_task_snapshot(task,revision,recorded,report) values(?,?,?,?)",
                    task.id(),next.number,next.at,sync.encode(parts));
                revisions.add(next);
            }
        }
        var byId=new HashMap<MergeRequestId,Reader>();
        readers.forEach((merge,reader)->byId.put(merge.id(),reader));
        return revisions.stream().map(r->project(target,r,byId,
            task.status()!=Status.IN_PROGRESS || r.number<revisions.size())).toList();
    }

    private List<Part> inspect(Target target,JsonNode issue,Map<SelectedMerge,Reader> readers,List<Part> prior,
                               List<SelectedMerge> recorded) {
        var requirements=requirements(issue,readers.keySet(),prior.isEmpty(),recorded);
        var docs=DeliveryRuns.measure("retrieve-approvals",()->investigation.readableApprovals(ticket.project,ticket.account,ticket.access)).stream()
            .filter(d->d.context().issues().contains(target.issue()) || readers.keySet().stream().anyMatch(m->
                m.repositoryId()==ticket.access.id() && m.mr()==d.ref().mr())).toList();
        var request=new Ticket(target,ticket.access.token(),issue,docs,requirements);
        var parts=new ArrayList<Part>();
        var failures=new HashMap<MergeRequestId,Set<TestResult>>();
        for(var entry:readers.entrySet()) {
            var m=entry.getKey();
            var reader=entry.getValue();
            var code=new Target(m.repository(),target.issue(),m.mr(),target.environment(),target.configuration());
            String path=GitLab.mr(m.repository(),m.mr());
            var mr=reader.read(path);
            if(mr==null || mr.path("iid").asInt()!=m.mr()) throw new ResponseStatusException(NOT_FOUND);
            var previous=prior.stream().filter(p->p.merge.id().equals(m.id())).findFirst().map(part->{
                var history=tasks.new Reader(ticket.project,ticket.account,reader.access,part.merge.repository());
                history.ticketReader=ticket;
                return history.forReview(part.report);
            }).orElse(null);
            if(previous!=null) for(var test:previous.tests())
                if(test.outcome().equals("fail")) failures.computeIfAbsent(m.id(),k->new HashSet<>()).add(test);
            // Only the ticket can narrow the initial mapping. Editing an MR cannot remove a failing check.
            var scenarios=new LinkedHashSet<String>();
            prior.stream().filter(p->p.merge.id().equals(m.id())).forEach(p->scenarios.addAll(p.scenarios));
            for(var req:requirements) {
                if(req.merges().isEmpty() || req.merges().contains(m.id())) scenarios.add(req.text());
            }
            var report=investigation.investigate(code,reader.access,mr,null,previous,request,scenarios);
            var review=review(reader,m,report.sha());
            if(!report.sha().equals(sync.git.optional(reader.access.token(),path).path("sha").asText()))
                throw new ResponseStatusException(CONFLICT,"提交已变化，请重新核对");
            parts.add(new Part(m,report,review,List.copyOf(scenarios)));
        }
        var expected=new HashMap<String,Set<TestedVersion>>();
        for(var part:parts) for(String scenario:part.scenarios)
            expected.computeIfAbsent(scenario,k->new HashSet<>()).add(part.version());
        return parts.stream().map(p->p.relevantTests(target,expected,readers.get(p.merge),
            failures.getOrDefault(p.merge.id(),Set.of()))).toList();
    }

    private GitLabTimeline.Review approval(Reader reader,SelectedMerge m,String sha) {
        String path=GitLab.mr(m.repository(),m.mr());
        var state=reader.read(path+"/approval_state");
        var rule=state==null?null:GitLabTimeline.ruleReview(m.mr(),sha,state);
        if(rule!=null) return rule;
        var current=reader.read(path+"/approvals");
        if(current==null) return null;
        var event=sync.hooks(reader.project,reader.access).stream().filter(e->e.mr()==m.mr() && sha.equals(e.sha()) &&
            ApprovalHistory.overall(e)).max(Comparator.comparing(GitLabTimeline.Review::at)).orElse(null);
        if(event!=null && event.action().equals("approved") && !current.path("approved").asBoolean()) return null;
        return event;
    }
    private static String label(GitLabTimeline.Review rule) {
        return ApprovalHistory.label(rule)+" · "+rule.actor()+" "+rule.rules();
    }
    private Review review(Reader reader,SelectedMerge m,String sha) {
        var token=reader.access.token();
        String path=GitLab.mr(m.repository(),m.mr()),url=sync.git.host+"/"+m.repository()+"/-/merge_requests/"+m.mr();
        var rule=approval(reader,m,sha);
        String endpoint=path+(rule!=null && rule.action().startsWith("rules_")?"/approval_state":"/approvals");
        var versions=sync.git.list(token,path+"/versions");
        var time=versions.stream().filter(v->sha.equals(v.path("head_commit_sha").asText()))
            .map(v->Instant.parse(v.required("created_at").asText())).max(Comparator.naturalOrder()).orElseThrow(()->new ResponseStatusException(CONFLICT));
        boolean fresh=false;
        var discussions=new ArrayList<Source>();
        var suggestions=new ArrayList<Source>();
        for(var note:sync.git.optionalList(token,path+"/notes")) {
            long id=note.path("id").asLong();
            if(id<=0) continue;
            if(note.path("system").asBoolean()) {
                if("approved this merge request".equals(note.path("body").asText()) && note.hasNonNull("created_at") &&
                    !Instant.parse(note.get("created_at").asText()).isBefore(time)) fresh=true;
                continue;
            }
            String body=note.path("body").asText("").strip();
            var source=new Source(path+"/notes/"+id,url+"#note_"+id,body);
            if(body.matches("(?s)^修改建议[：:].+") || body.contains("```suggestion")) suggestions.add(source);
            else if(!body.isBlank()) discussions.add(source);
        }
        if(rule!=null && rule.action().equals("rules_met") && versions.size()>1 && !fresh)
            return new Review("新提交待审阅",null,discussions,suggestions);
        var proof=rule==null?null:new Source(endpoint,url,label(rule));
        return new Review(rule==null?"待核实":ApprovalHistory.label(rule),proof,discussions,suggestions);
    }

    // Without the ticket, only disclose scenarios stated independently in the readable MR.
    private Report independent(Part part,Reader reader) {
        var m=part.merge;
        var mr=reader.read(GitLab.mr(reader.access.repository(),m.mr()));
        var lines=mr==null?List.<String>of():mr.path("description").asText().lines().map(String::strip).toList();
        var report=part.report;
        var items=report.items().stream().filter(item->lines.contains(item.scenario()))
            .map(i->new Item(i.scenario(),"待核实",List.of(),i.code(),i.fingerprint(),i.implementation())).toList();
        var tests=report.tests().stream().filter(t->t.source().belongsTo(m.repository()) &&
            t.source().endpoint().endsWith("/artifacts/delivery-tests.json")).toList();
        return new Report(report.sha(),items,tests,List.of(),List.of(),report.acceptance());
    }
    private Snapshot project(Target target,Revision revision,Map<MergeRequestId,Reader> readers,boolean historical) {
        var byScenario=new LinkedHashMap<String,List<MergeCheck>>();
        var decisions=new LinkedHashMap<String,List<Row>>();
        var integrations=new LinkedHashMap<TestResult,Reader>();
        var versions=new ArrayList<TestedVersion>();
        var releases=new LinkedHashSet<Citation>();
        var deployments=new LinkedHashSet<Citation>();
        boolean completeScope=ticket.access!=null && readers.size()==revision.parts.size();
        boolean allDeployed=completeScope;
        var hidden=new HashSet<String>();
        boolean verified=completeScope,fullyVisible=completeScope;
        for(var part:revision.parts) if(!readers.containsKey(part.merge.id())) hidden.addAll(part.scenarios);
        for(var part:revision.parts) {
            var reader=readers.get(part.merge.id());
            if(reader==null) continue;
            var m=new SelectedMerge(part.merge.repositoryId(),reader.access.repository(),part.merge.mr());
            if(!m.repository().equals(part.merge.repository())) {
                reader=tasks.new Reader(ticket.project,ticket.account,reader.access,part.merge.repository());
                if(ticket.access!=null) reader.ticketReader=ticket;
            }
            versions.add(part.version());
            var report=ticket.access==null?independent(part,reader):part.report;
            for(var test:report.tests()) {
                if(test.versions().isEmpty() || !test.applies(target)) continue;
                if(!test.sha().isEmpty() && !test.sha().equals(part.report.sha())) continue;
                integrations.putIfAbsent(test,reader);
            }
            var scoped=new Report(report.sha(),report.items().stream().filter(i->part.scenarios.contains(i.scenario())).toList(),
                report.tests(),report.releases(),report.deployments(),report.acceptance());
            var projected=tasks.project(new Stored(revision.number,revision.at,scoped),target,reader);
            if(completeScope) {
                if(versions.size()==1) releases.addAll(projected.release());
                else releases.retainAll(projected.release());
                allDeployed &= !projected.deployment().isEmpty();
                deployments.addAll(projected.deployment());
            }
            var review=part.review;
            var rule=historical?null:approval(reader,m,part.report.sha());
            // A newer head's rules cannot supersede a recorded decision. Access is still required.
            boolean reviewed=review.proof!=null && reader.allows(review.proof)
                && (historical || rule!=null && label(rule).equals(review.proof.quote()));
            String status=reviewed || review.proof==null?review.status:"待核实";
            fullyVisible &= projected.fullyVisible() && (review.proof==null || reviewed);
            verified &= reviewed && status.equals("已获批") && projected.verified();
            // A missing proof must never turn a joint requirement into an independent one.
            for(var scenario:part.scenarios)
                if(projected.items().stream().noneMatch(row->row.scenario().equals(scenario))) hidden.add(scenario);
            for(var row:projected.items()) {
                if(hidden.contains(row.scenario()) || !part.scenarios.contains(row.scenario())) continue;
                var evidence=new ArrayList<>(row.evidence());
                evidence.add(new Citation(sync.git.host+"/"+m.repository()+"/-/merge_requests/"+m.mr()+"/diffs",
                    m.repository()+" !"+m.mr()+" · 查看改动"));
                if(reviewed) evidence.add(reader.citation(review.proof));
                var check=new MergeCheck(m.repositoryId(),m.repository(),m.mr(),part.report.sha(),status,
                    row.implementation(),row.test(),evidence,reader.citations(review.discussions),reader.citations(review.suggestions.stream()
                        .filter(s->row.approval().equals("已获批") && s.quote().contains(row.scenario())).toList()));
                byScenario.computeIfAbsent(row.scenario(),k->new ArrayList<>()).add(check);
                decisions.computeIfAbsent(row.scenario(),k->new ArrayList<>()).add(row);
            }
        }
        var rows=new ArrayList<Row>();
        for(var entry:byScenario.entrySet()) {
            var scenario=entry.getKey();
            if(hidden.contains(scenario)) continue;
            var checks=entry.getValue();
            var joint=integration(scenario,checks,integrations);
            fullyVisible &= joint.fullyVisible;
            rows.add(summarize(target,scenario,checks,decisions.get(scenario),joint));
        }
        verified &= hidden.isEmpty() && !rows.isEmpty() && rows.stream().allMatch(r->r.todo().isEmpty());
        return new Snapshot(revision.number,revision.at,"",target.environment(),target.configuration(),rows,
            List.copyOf(releases),allDeployed?List.copyOf(deployments):List.of(),verified,fullyVisible && hidden.isEmpty() && !rows.isEmpty(),versions);
    }

    record Integration(String status,List<Citation> evidence,boolean fullyVisible) {}
    private Integration integration(String scenario,List<MergeCheck> checks,Map<TestResult,Reader> records) {
        if(checks.stream().map(MergeCheck::repositoryId).distinct().count()<2)
            return new Integration("",List.of(),true);
        var expected=new HashSet<TestedVersion>();
        for(var check:checks) expected.add(new TestedVersion(check.repositoryId(),check.mr(),check.sha()));
        var outcomes=new HashSet<String>();
        var evidence=new ArrayList<Citation>();
        boolean unresolved=false,fullyVisible=true;
        for(var entry:records.entrySet()) {
            var record=entry.getKey();
            var reader=entry.getValue();
            if(!record.scenario().equals(scenario) || !record.matches(expected)) continue;
            var source=record.source();
            if(!record.sha().isEmpty() && expected.stream().noneMatch(v->v.sha().equals(record.sha()) &&
                    (ticket.owns(source) || v.repositoryId()==reader.access.id()))) continue;
            if(!reader.allows(source)) {
                fullyVisible=false;
                unresolved |= record.outcome().equals("fail");
                continue;
            }
            evidence.add(reader.citation(source));
            outcomes.add(record.outcome());
        }
        return new Integration(outcomes.size()>1?"结果矛盾":outcomes.contains("fail")?"失败":
            outcomes.contains("pass") && !unresolved?"通过":"待测试",List.copyOf(evidence),fullyVisible);
    }
    private Row summarize(Target target,String scenario,List<MergeCheck> checks,List<Row> decisions,Integration joint) {
        String approval=decisions.stream().map(Row::approval).filter(s->!s.equals("已获批")).findFirst().orElse("已获批");
        String implementation=checks.stream().anyMatch(c->c.implementation().equals("缺口"))?"缺口":
            checks.stream().allMatch(c->c.implementation().equals("符合"))?"符合":"无法确定";
        var tests=new HashSet<String>();
        checks.forEach(c->tests.add(c.test()));
        if(!joint.status.isEmpty()) tests.add(joint.status);
        String test=tests.contains("结果矛盾")?"结果矛盾":tests.contains("失败")?"失败":tests.contains("待测试")?"待测试":"通过";
        var todo=new LinkedHashSet<String>();
        for(var row:decisions) if(!row.todo().isEmpty()) todo.add(row.todo());
        if(checks.stream().anyMatch(c->!c.review().equals("已获批"))) todo.add("核实 MR 审批");
        switch(joint.status) {
            case "待测试" -> todo.add("补充联调测试证据");
            case "失败" -> todo.add("联调失败，修复并复测");
            case "结果矛盾" -> todo.add("解释联调差异并复测");
        }
        var sources=new LinkedHashSet<Citation>();
        if(ticket.access!=null) sources.add(new Citation(investigation.base(target)+"issues/"+target.issue(),"需求 #"+target.issue()+" · "+scenario));
        decisions.forEach(row->sources.addAll(row.evidence()));
        return new Row(scenario,approval,implementation,test,String.join("、",todo),List.copyOf(sources),checks,joint.status,joint.evidence);
    }
}
