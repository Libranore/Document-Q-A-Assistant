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
    record Part(SelectedMerge merge,Report report,Review review,List<String> mentioned) {}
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
        var docs=investigation.readableApprovals(ticket.project,ticket.account,ticket.access).stream()
            .filter(d->d.context().issues().contains(target.issue()) || readers.keySet().stream().anyMatch(m->
                m.repositoryId()==ticket.access.id() && m.mr()==d.ref().mr())).toList();
        var parts=new ArrayList<Part>();
        for(var entry:readers.entrySet()) {
            var m=entry.getKey();
            var reader=entry.getValue();
            var code=new Target(m.repository(),target.issue(),m.mr(),target.environment(),target.configuration());
            String path=GitLab.mr(m.repository(),m.mr());
            var mr=reader.read(path);
            if(mr==null || mr.path("iid").asInt()!=m.mr()) throw new ResponseStatusException(NOT_FOUND);
            var previous=prior.stream().filter(p->p.merge.equals(m)).map(Part::report).findFirst().orElse(null);
            var report=investigation.investigate(code,reader.access,issue,mr,null,previous,docs,target,ticket.access);
            var mentioned=report.items().stream().map(Item::scenario).filter(s->mr.path("description").asText("").contains(s)).toList();
            var review=review(reader,m,report.sha());
            if(!report.sha().equals(sync.git.optional(reader.access.token(),path).path("sha").asText()))
                throw new ResponseStatusException(CONFLICT,"提交已变化，请重新核对");
            parts.add(new Part(m,report,review,mentioned));
        }
        return parts;
    }

    private Review review(Reader reader,SelectedMerge m,String sha) {
        var token=reader.access.token();
        String path=GitLab.mr(m.repository(),m.mr()),url=sync.git.host+"/"+m.repository()+"/-/merge_requests/"+m.mr();
        var rule=GitLabTimeline.ruleReview(m.mr(),sha,sync.git.optional(token,path+"/approval_state"));
        String endpoint=path+"/approval_state";
        if(rule==null) {
            rule=sync.hooks(reader.project,reader.access).stream().filter(e->e.mr()==m.mr() && sha.equals(e.sha()) &&
                ApprovalHistory.overall(e)).max(Comparator.comparing(GitLabTimeline.Review::at)).orElse(null);
            endpoint=path+"/approvals";
        }
        var discussions=new ArrayList<Source>();
        var suggestions=new ArrayList<Source>();
        for(var note:sync.git.optionalList(token,path+"/notes")) {
            long id=note.path("id").asLong();
            if(id<=0 || note.path("system").asBoolean()) continue;
            String body=note.path("body").asText("").strip();
            var source=new Source(path+"/notes/"+id,url+"#note_"+id,body);
            if(body.matches("(?s)^(修改建议|建议)[：:].+") || body.contains("```suggestion")) suggestions.add(source);
            else if(!body.isBlank()) discussions.add(source);
        }
        var proof=rule==null?null:new Source(endpoint,url,ApprovalHistory.label(rule)+" · "+rule.actor()+" "+rule.rules());
        return new Review(rule==null?"待核实":ApprovalHistory.label(rule),proof,discussions,suggestions);
    }

    private Snapshot project(Target target,Revision revision,Map<SelectedMerge,Reader> readers) {
        var byScenario=new LinkedHashMap<String,List<MergeCheck>>();
        var decisions=new LinkedHashMap<String,List<Row>>();
        var mentioned=new HashSet<String>();
        revision.parts.forEach(p->mentioned.addAll(p.mentioned));
        for(var part:revision.parts) {
            var m=part.merge;
            var reader=readers.get(m);
            if(reader==null) continue;
            var projected=tasks.project(new Stored(revision.number,revision.at,part.report),target,reader);
            var review=part.review;
            boolean reviewed=reader.allows(review.proof);
            for(var row:projected.items()) {
                if(mentioned.contains(row.scenario()) && !part.mentioned.contains(row.scenario())) continue;
                var evidence=new ArrayList<>(row.evidence());
                if(reviewed) evidence.add(new Citation(review.proof.url(),review.proof.quote()));
                var check=new MergeCheck(m.repositoryId(),m.repository(),m.mr(),part.report.sha(),reviewed?review.status:"待核实",
                    row.implementation(),row.test(),evidence,reader.citations(review.discussions),reader.citations(review.suggestions));
                byScenario.computeIfAbsent(row.scenario(),k->new ArrayList<>()).add(check);
                decisions.computeIfAbsent(row.scenario(),k->new ArrayList<>()).add(row);
            }
        }
        var rows=new ArrayList<Row>();
        for(var entry:byScenario.entrySet()) rows.add(summarize(entry.getKey(),entry.getValue(),decisions.get(entry.getKey())));
        return new Snapshot(revision.number,revision.at,"",target.environment(),target.configuration(),rows,List.of(),List.of(),false);
    }

    private Row summarize(String scenario,List<MergeCheck> checks,List<Row> decisions) {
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
        var sources=decisions.stream().flatMap(r->r.evidence().stream()).distinct().toList();
        return new Row(scenario,approval,implementation,test,String.join("、",todo),sources,checks);
    }
}
