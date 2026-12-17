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
    record Part(SelectedMerge merge,Report report,Review review,List<String> scenarios) {}
    record Revision(int number,String at,List<Part> parts) {}

    List<Snapshot> snapshots(Task task,List<SelectedMerge> merges,JsonNode issue,boolean refresh) {
        var revisions=new ArrayList<>(data.db.query("select revision,recorded,report from delivery_task_snapshot where task=? order by revision",
            (r,i)->new Revision(r.getInt(1),r.getString(2),sync.decode(r.getString(3),new TypeReference<List<Part>>(){})),task.id()));
        var readers=new LinkedHashMap<SelectedMerge,Reader>();
        for(var merge:merges) {
            var access=sync.access(ticket.project,ticket.account,merge.repositoryId());
            if(access==null || !merge.repository().equals(access.repository())) throw new ResponseStatusException(NOT_FOUND);
            var reader=tasks.new Reader(ticket.project,ticket.account,access);
            reader.ticketReader=ticket;
            readers.put(merge,reader);
        }
        if(refresh) {
            var prior=revisions.isEmpty()?List.<Part>of():revisions.get(revisions.size()-1).parts;
            var parts=inspect(task.target(),issue,readers,prior);
            if(!parts.equals(prior)) {
                var next=new Revision(revisions.size()+1,Instant.now().toString(),parts);
                data.db.update("insert into delivery_task_snapshot(task,revision,recorded,report) values(?,?,?,?)",
                    task.id(),next.number,next.at,sync.encode(parts));
                revisions.add(next);
            }
        }
        return revisions.stream().map(r->project(task.target(),r,readers)).toList();
    }

    private List<Part> inspect(Target target,JsonNode issue,Map<SelectedMerge,Reader> readers,List<Part> prior) {
        var requirements=requirements(issue.path("description").asText());
        var selected=new HashSet<String>();
        for(var m:readers.keySet()) selected.add(m.repository()+"!"+m.mr());
        var docs=DeliveryRuns.measure("retrieve-approvals",()->investigation.readableApprovals(ticket.project,ticket.account,ticket.access)).stream()
            .filter(d->d.context().issues().contains(target.issue()) || readers.keySet().stream().anyMatch(m->
                m.repositoryId()==ticket.access.id() && m.mr()==d.ref().mr())).toList();
        var request=new Ticket(target,ticket.access.token(),issue,docs);
        var parts=new ArrayList<Part>();
        for(var entry:readers.entrySet()) {
            var m=entry.getKey();
            var reader=entry.getValue();
            var code=new Target(m.repository(),target.issue(),m.mr(),target.environment(),target.configuration());
            String path=GitLab.mr(m.repository(),m.mr());
            var mr=reader.read(path);
            if(mr==null || mr.path("iid").asInt()!=m.mr()) throw new ResponseStatusException(NOT_FOUND);
            var previous=prior.stream().filter(p->p.merge.equals(m)).map(Part::report).findFirst().orElse(null);
            var report=investigation.investigate(code,reader.access,mr,null,previous,request);
            // Only the ticket can narrow the initial mapping. Editing an MR cannot remove a failing check.
            var scenarios=new LinkedHashSet<String>();
            prior.stream().filter(p->p.merge.equals(m)).forEach(p->scenarios.addAll(p.scenarios));
            for(var req:requirements) {
                boolean scoped=!req.merges().isEmpty() && selected.containsAll(req.merges());
                if(!scoped || req.merges().contains(m.repository()+"!"+m.mr())) scenarios.add(req.text());
            }
            var review=review(reader,m,report.sha());
            if(!report.sha().equals(sync.git.optional(reader.access.token(),path).path("sha").asText()))
                throw new ResponseStatusException(CONFLICT,"提交已变化，请重新核对");
            parts.add(new Part(m,report,review,List.copyOf(scenarios)));
        }
        return parts;
    }

    private GitLabTimeline.Review approval(Reader reader,SelectedMerge m,String sha) {
        String path=GitLab.mr(m.repository(),m.mr());
        var state=reader.read(path+"/approval_state");
        var rule=state==null?null:GitLabTimeline.ruleReview(m.mr(),sha,state);
        if(rule!=null) return rule;
        if(reader.read(path+"/approvals")==null) return null;
        return sync.hooks(reader.project,reader.access).stream().filter(e->e.mr()==m.mr() && sha.equals(e.sha()) &&
            ApprovalHistory.overall(e)).max(Comparator.comparing(GitLabTimeline.Review::at)).orElse(null);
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

    private Snapshot project(Target target,Revision revision,Map<SelectedMerge,Reader> readers) {
        var byScenario=new LinkedHashMap<String,List<MergeCheck>>();
        var decisions=new LinkedHashMap<String,List<Row>>();
        var hidden=new HashSet<String>();
        for(var part:revision.parts) if(!readers.containsKey(part.merge)) hidden.addAll(part.scenarios);
        for(var part:revision.parts) {
            var m=part.merge;
            var reader=readers.get(m);
            if(reader==null) continue;
            var projected=tasks.project(new Stored(revision.number,revision.at,part.report),target,reader);
            var review=part.review;
            var rule=approval(reader,m,part.report.sha());
            boolean reviewed=review.proof!=null && rule!=null && label(rule).equals(review.proof.quote()) && reader.allows(review.proof);
            String status=reviewed || review.proof==null?review.status:"待核实";
            for(var row:projected.items()) {
                if(hidden.contains(row.scenario()) || !part.scenarios.contains(row.scenario())) continue;
                var evidence=new ArrayList<>(row.evidence());
                evidence.add(new Citation(sync.git.host+"/"+m.repository()+"/-/merge_requests/"+m.mr()+"/diffs",
                    m.repository()+" !"+m.mr()+" · 查看改动"));
                if(reviewed) evidence.add(new Citation(review.proof.url(),review.proof.quote()));
                var check=new MergeCheck(m.repositoryId(),m.repository(),m.mr(),part.report.sha(),status,
                    row.implementation(),row.test(),evidence,reader.citations(review.discussions),reader.citations(review.suggestions.stream()
                        .filter(s->row.approval().equals("已获批") && s.quote().contains(row.scenario())).toList()));
                byScenario.computeIfAbsent(row.scenario(),k->new ArrayList<>()).add(check);
                decisions.computeIfAbsent(row.scenario(),k->new ArrayList<>()).add(row);
            }
        }
        var rows=new ArrayList<Row>();
        for(var entry:byScenario.entrySet()) rows.add(summarize(target,entry.getKey(),entry.getValue(),decisions.get(entry.getKey())));
        return new Snapshot(revision.number,revision.at,"",target.environment(),target.configuration(),rows,List.of(),List.of(),false);
    }

    private Row summarize(Target target,String scenario,List<MergeCheck> checks,List<Row> decisions) {
        String approval=decisions.stream().map(Row::approval).filter(s->!s.equals("已获批")).findFirst().orElse("已获批");
        String implementation=checks.stream().anyMatch(c->c.implementation().equals("缺口"))?"缺口":
            checks.stream().allMatch(c->c.implementation().equals("符合"))?"符合":"无法确定";
        boolean joint=checks.stream().map(MergeCheck::repositoryId).distinct().count()>1 || scenario.contains("联调");
        String test=checks.stream().map(MergeCheck::test).filter(s->s.equals("失败") || s.equals("结果矛盾")).findFirst()
            .orElse(joint || checks.stream().anyMatch(c->!c.test().equals("通过"))?"待测试":"通过");
        var todo=new LinkedHashSet<String>();
        for(var row:decisions) if(!row.todo().isEmpty()) todo.add(row.todo());
        if(checks.stream().anyMatch(c->!c.review().equals("已获批"))) todo.add("核实 MR 审批");
        if(joint) todo.add("补充联调测试");
        var sources=new LinkedHashSet<Citation>();
        sources.add(new Citation(investigation.base(target)+"issues/"+target.issue(),"需求 #"+target.issue()+" · "+scenario));
        decisions.forEach(row->sources.addAll(row.evidence()));
        return new Row(scenario,approval,implementation,test,String.join("、",todo),List.copyOf(sources),checks);
    }
}
