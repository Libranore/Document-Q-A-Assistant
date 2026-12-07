package local.workspace.delivery;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.Instant;
import java.util.*;
import java.util.regex.Pattern;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;
import static local.workspace.delivery.ApprovalHistory.*;
import static local.workspace.delivery.EvidenceSearch.digest;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class TaskInvestigation {
    record Target(String repository,int issue,int mr,String environment) {}
    record Source(String endpoint,String url,String quote) {}
    record TestResult(String scenario,String sha,String environment,String outcome,Source source,String corrects,Source log) {}
    record Item(String scenario,String gate,List<Source> approvals,String code,String fingerprint,Source implementation) {}
    record Report(String sha,List<Item> items,List<TestResult> tests,List<Source> releases,List<Source> deployments,Map<String,String> acceptance) {}
    record Requirement(String text,List<String> dependencies) {}
    record Change(String path,String diff) {}
    record Finding(String status,String path,String quote) {}
    private final GitLab git;
    private final ApprovalHistory approvals;
    private final DecisionInquiry worker;
    private final ObjectMapper json;
    TaskInvestigation(GitLab git,ApprovalHistory approvals,DecisionInquiry worker,ObjectMapper json) {
        this.git=git;this.approvals=approvals;this.worker=worker;this.json=json;
    }
    static String issuePath(Target t) {return GitLab.project(t.repository)+"/issues/"+t.issue;}
    String base(Target t) {return git.host+"/"+t.repository+"/-/";}
    private static List<Requirement> requirements(String body) {
        var result=new ArrayList<Requirement>();
        for(String line:body.lines().toList()) {
            var match=Pattern.compile("^\\s*[-*] \\[[ xX]\\] (.+?)(?:（依赖：([^）]+)）)?\\s*$").matcher(line);
            if(match.matches()) result.add(new Requirement(match.group(1).strip(),match.group(2)==null?List.of():
                Arrays.stream(match.group(2).split("、")).map(String::strip).toList()));
        }
        if(result.isEmpty() && !body.isBlank()) result.add(new Requirement(body.strip(),List.of()));
        if(result.isEmpty() || result.size()>100 || result.stream().map(Requirement::text).distinct().count()!=result.size())
            throw new ResponseStatusException(UNPROCESSABLE_ENTITY,"票据需要可区分的要求");
        return result;
    }
    private List<Source> approval(Document doc,List<Document> versions,String requirement) {
        boolean covers=doc.text().lines().map(s->s.replaceFirst("^\\s*(?:[-*] (?:\\[[ xX]\\] )?)?","").strip())
            .anyMatch(requirement::equals);
        if(!covers) return List.of();
        var ref=doc.ref();
        var reviews=versions.stream().filter(d->d.ref().mr()==ref.mr() && d.ref().path().equals(ref.path()) &&
            d.ref().blob().equals(ref.blob())).flatMap(d->d.reviews().stream()).distinct()
            .sorted(Comparator.comparing(GitLabTimeline.Review::at)).toList();
        var status=ApprovalHistory.documentStatus(reviews);
        if(status==null || !Set.of("approved","rules_met").contains(status.action())) return List.of();
        String mr=GitLab.mr(ref.repository(),ref.mr());
        return List.of(new Source(mr,doc.mrUrl(),"!"+ref.mr()),
            new Source(GitLab.file(ref.repository(),ref.path(),ref.sha()),doc.fileUrl(),requirement),
            new Source(mr+(status.action().equals("rules_met")?"/approval_state":"/approvals"),doc.mrUrl(),status.actor()+" · "+status.at()));
    }
    private boolean eligible(String name,Map<String,Requirement> requirements,Map<String,List<Source>> approved,Set<String> seen,Set<Source> proof) {
        var req=requirements.get(name);
        if(req==null || !seen.add(name) || approved.get(name).isEmpty()) return false;
        proof.addAll(approved.get(name));
        for(String dependency:req.dependencies) if(!eligible(dependency,requirements,approved,seen,proof)) return false;
        seen.remove(name);
        return true;
    }
    Report investigate(String project,String account,Target t,RepositorySync.Access access,JsonNode issue,JsonNode merge,
                       String selected,Report previous) {
        String token=access.token(), mr=GitLab.mr(t.repository,t.mr);
        String sha=selected==null?merge.path("sha").asText():selected;
        if(!sha.matches("[0-9a-fA-F]{40}|[0-9a-fA-F]{64}")) throw new ResponseStatusException(BAD_REQUEST);
        var rev=git.list(token,mr+"/versions").stream().filter(v->sha.equals(v.path("head_commit_sha").asText())).findFirst()
            .orElseThrow(()->new ResponseStatusException(CONFLICT,"无法定位目标 MR 版本"));
        String version=mr+"/versions/"+rev.required("id").asLong();
        var diffs=new ArrayList<Change>();
        for(var d:git.get(token,version).path("diffs")) {
            String path=d.path("new_path").asText(),diff=d.path("diff").asText();
            if(!d.path("deleted_file").asBoolean() && !path.matches("(?i).*\\.(md|markdown)") && !diff.isBlank()) diffs.add(new Change(path,diff));
        }
        var docs=approvals.documents(project,account,Instant.now(),null).stream()
            .filter(d->d.context().issues().contains(t.issue) || d.ref().mr()==t.mr).toList();
        var latest=new LinkedHashMap<List<Object>,Document>();
        for(var doc:docs) latest.put(List.of(doc.ref().mr(),doc.ref().path()),doc);
        var required=new LinkedHashMap<String,Requirement>();
        var approved=new HashMap<String,List<Source>>();
        for(var req:requirements(issue.path("description").asText())) {
            required.put(req.text,req);
            approved.put(req.text,latest.values().stream().map(d->approval(d,docs,req.text)).filter(p->!p.isEmpty()).findFirst().orElse(List.of()));
        }
        var items=new ArrayList<Item>();
        var pending=new ArrayList<String>();
        var cached=new HashMap<String,Finding>();
        String fingerprint=digest(diffs.toString());
        for(var req:required.values()) {
            var proofs=new LinkedHashSet<Source>();
            boolean ready=eligible(req.text,required,approved,new HashSet<>(),proofs);
            String gate=ready?"已获批":approved.get(req.text).isEmpty()?"等待批准":"等待依赖项获批";
            items.add(new Item(req.text,gate,List.copyOf(proofs),"无法确定",fingerprint,null));
            if(!ready || diffs.isEmpty()) continue;
            if(previous!=null) previous.items.stream().filter(i->i.scenario.equals(req.text) &&
                i.approvals.equals(List.copyOf(proofs)) && i.implementation!=null && i.gate.equals("已获批")).findFirst().ifPresent(i->{
                    for(var change:diffs) if(codeUrl(t,previous.sha,change.path).equals(i.implementation.url) &&
                        digest(change.diff).equals(i.fingerprint))
                        cached.put(req.text,new Finding(i.code,change.path,i.implementation.quote));
                });
            if(!cached.containsKey(req.text)) pending.add(req.text);
        }
        var tests=new LinkedHashSet<TestResult>();
        if(previous!=null) tests.addAll(previous.tests);
        var releases=new ArrayList<Source>();
        readNotes(t,token,issue,t.issue,sha,Instant.parse(rev.required("created_at").asText()),true,tests,releases);
        for(var link:git.optionalList(token,issuePath(t)+"/links")) {
            int linked=link.path("iid").asInt();
            if(linked<=0 || !issue.hasNonNull("project_id") || issue.path("project_id").asLong()!=link.path("project_id").asLong(-1)) continue;
            var other=git.optional(token,GitLab.project(t.repository)+"/issues/"+linked);
            if(!other.isNull()) readNotes(t,token,other,linked,sha,Instant.MIN,false,tests,releases);
        }
        readJobs(t,token,sha,tests);
        var acceptance=new HashMap<String,String>();
        var affected=new ArrayList<String>();
        var matching=tests.stream().filter(r->sha.equals(r.sha) && t.environment.equals(r.environment)).toList();
        for(var item:items) {
            if(!item.gate.equals("已获批")) continue;
            var records=matching.stream().filter(r->r.scenario.equals(item.scenario)).toList();
            if(previous!=null && previous.sha.equals(sha) && previous.acceptance.containsKey(item.scenario) &&
                previous.tests.stream().filter(r->r.scenario.equals(item.scenario) && sha.equals(r.sha) && t.environment.equals(r.environment)).toList().equals(records))
                acceptance.put(item.scenario,previous.acceptance.get(item.scenario));
            else affected.add(item.scenario);
        }
        if(!pending.isEmpty() || !affected.isEmpty()) {
            // A new owner may lack access to evidence archived by a predecessor.
            var readable=matching.stream().filter(r->affected.contains(r.scenario))
                .filter(r->!git.optional(token,r.source.endpoint).isNull()).toList();
            var decision=worker.investigateDelivery(pending,diffs,affected,readable);
            cached.putAll(decision.findings());
            acceptance.putAll(decision.acceptance());
        }
        items.replaceAll(i->{
            Finding f=cached.get(i.scenario);
            if(f==null || !Set.of("符合","缺口").contains(f.status) || f.quote==null || f.quote.isBlank()) return i;
            var change=diffs.stream().filter(d->d.path.equals(f.path) && d.diff.lines().filter(line->line.startsWith("+") && !line.startsWith("+++"))
                .map(line->line.substring(1).strip()).anyMatch(line->!line.isEmpty() && line.equals(f.quote.strip()))).findFirst();
            if(change.isEmpty()) return i;
            return new Item(i.scenario,i.gate,i.approvals,f.status,digest(change.get().diff),new Source(version,codeUrl(t,sha,f.path),f.quote));
        });
        var deployments=new ArrayList<Source>();
        for(var d:git.optionalList(token,GitLab.project(t.repository)+"/deployments?environment="+GitLab.encode(t.environment)+"&status=success&sha="+sha)) {
            if(sha.equals(d.path("sha").asText()) && t.environment.equals(d.path("environment").path("name").asText()) && "success".equals(d.path("status").asText())) {
                long number=d.path("id").asLong();
                deployments.add(new Source(GitLab.project(t.repository)+"/deployments/"+number,base(t)+"environments/"+d.path("environment").path("id").asLong()+"/deployments/"+d.path("iid").asLong(number),"部署 #"+number));
            }
        }
        return new Report(sha,List.copyOf(items),List.copyOf(tests),releases,deployments,acceptance);
    }
    private String codeUrl(Target t,String sha,String path) {
        return base(t)+"blob/"+sha+"/"+Arrays.stream(path.split("/")).map(GitLab::encode).collect(java.util.stream.Collectors.joining("/"));
    }
    private void readNotes(Target t,String token,JsonNode issue,int iid,String sha,Instant revisionAt,boolean primary,Set<TestResult> tests,List<Source> releases) {
        String endpoint=GitLab.project(t.repository)+"/issues/"+iid+"/notes";
        for(var note:git.optionalList(token,endpoint)) {
            String body=note.path("body").asText().strip();
            long id=note.path("id").asLong();
            if(id<=0 || note.path("system").asBoolean()) continue;
            String url=base(t)+"issues/"+iid+"#note_"+id;
            if(body.startsWith("交付测试\n")) {
                try {
                    var r=json.readTree(body.substring(body.indexOf('\n')+1));
                    addTest(r,r.path("sha").asText(),new Source(endpoint+"/"+id,url,body),tests,null);
                } catch(com.fasterxml.jackson.core.JsonProcessingException ignored) { /* Unstructured notes cannot verify a scenario. */ }
            }
            boolean responsible=false;
            for(var a:issue.path("assignees")) if(a.path("username").asText().equals(note.path("author").path("username").asText())) responsible=true;
            if(primary && responsible && note.hasNonNull("created_at") && !Instant.parse(note.get("created_at").asText()).isBefore(revisionAt) &&
                body.matches("(?s)^(?:同意(?:先)?上线|今晚先上线)(?:[，。 ,].*)?$") &&
                (!body.matches("(?s).*[0-9a-f]{40}.*") || body.contains(sha)))
                releases.add(new Source(endpoint+"/"+id,url,body));
        }
    }
    private void readJobs(Target t,String token,String sha,Set<TestResult> tests) {
        String root=GitLab.project(t.repository);
        for(var pipeline:git.optionalList(token,root+"/pipelines?sha="+sha)) {
            if(!sha.equals(pipeline.path("sha").asText())) continue;
            long pipelineId=pipeline.path("id").asLong();
            for(var job:git.optionalList(token,root+"/pipelines/"+pipelineId+"/jobs?include_retried=true")) {
                long id=job.path("id").asLong();
                if(id<=0 || !sha.equals(job.path("commit").path("id").asText()) || job.path("artifacts_file").isMissingNode()) continue;
                String endpoint=root+"/jobs/"+id+"/artifacts/delivery-tests.json";
                var rows=git.optional(token,endpoint);
                if(rows.isArray()) for(var row:rows) {
                    Source log=null;
                    var correction=row.path("correction");
                    if(correction.path("report").asText().matches("[a-f0-9]{64}") && !correction.path("reason").asText().isBlank()) {
                        String logPath=root+"/jobs/"+id+"/artifacts/delivery-trace.json";
                        var trace=git.optional(token,logPath);
                        if(trace.isArray()) for(var entry:trace) {
                            if(sha.equals(entry.path("sha").asText()) && row.path("scenario").equals(entry.path("scenario")) &&
                                row.path("environment").equals(entry.path("environment")) && correction.equals(entry.path("correction")))
                                log=new Source(logPath,base(t)+"jobs/"+id+"/artifacts/file/delivery-trace.json",entry.toString());
                        }
                    }
                    addTest(row,sha,new Source(endpoint,base(t)+"jobs/"+id+"/artifacts/file/delivery-tests.json",
                        "流水线 #"+pipelineId+" · 构建 #"+id+" · "+row.toString()),tests,log);
                }
            }
        }
    }
    private void addTest(JsonNode row,String sha,Source source,Set<TestResult> tests,Source log) {
        String scenario=row.path("scenario").asText(),env=row.path("environment").asText(),result=row.path("result").asText();
        if(!sha.matches("[0-9a-f]{40}|[0-9a-f]{64}") || !row.path("sha").asText(sha).equals(sha) ||
            scenario.isBlank() || env.isBlank() || !Set.of("pass","fail").contains(result)) return;
        tests.add(new TestResult(scenario,sha,env,result,source,log==null?null:row.path("correction").path("report").asText(),log));
    }
}
