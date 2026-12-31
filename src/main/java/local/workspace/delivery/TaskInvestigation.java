package local.workspace.delivery;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.Instant;
import local.workspace.ManualMarkdown;
import local.workspace.ModelTrace;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;
import local.workspace.delivery.DeliveryTasks.MergeRequestId;
import local.workspace.delivery.DeliveryTasks.SelectedMerge;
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
    record Target(String repository,int issue,int mr,String environment,String configuration) {
        Target at(String path) {return new Target(path,issue,mr,environment,configuration);}
    }
    record Ticket(Target target,GitLab.Token token,JsonNode issue,List<Document> documents,List<Requirement> requirements) {}
    record ApprovalProof(int mr,String sha,String path,String blob,String action,String actor,Instant at) {}
    record Source(String endpoint,String url,String quote,ApprovalProof approval) {
        Source(String endpoint,String url,String quote) {this(endpoint,url,quote,null);}
        boolean matches(JsonNode live) {
            if(live==null || live.isNull()) return false;
            if(endpoint.matches(".*/notes/[0-9]+")) return quote.equals(live.path("body").asText().strip());
            if(endpoint.endsWith("/artifacts/delivery-tests.json") || endpoint.endsWith("/artifacts/delivery-trace.json")) {
                if(!live.isArray()) return false;
                for(var row:live) if(quote.equals(row.toString()) || quote.endsWith(" · "+row)) return true;
                return false;
            }
            return true;
        }
        boolean belongsTo(String repository) {return endpoint.startsWith(GitLab.project(repository)+"/");}
    }
    record TestedVersion(long repositoryId,int mr,String sha) {
        static boolean sameSet(List<TestedVersion> actual,Set<TestedVersion> expected) {
            return actual!=null && actual.size()==expected.size() && expected.equals(new HashSet<>(actual));
        }
    }
    record TestResult(String scenario,String sha,String environment,String configuration,String outcome,Source source,String corrects,String observation,String subject,Source log,List<TestedVersion> versions) {
        TestResult {versions=versions==null?List.of():List.copyOf(versions);}
        String key() {return digest(source.url+"\n"+source.quote);}
        Map<String,String> identity() {return Map.of("sha",sha,"environment",environment,"configuration",configuration,"scenario",scenario,"digest",key());}
        boolean matches(Target target,String revision) {return versions.isEmpty() && sha.equals(revision) && applies(target);}
        boolean matches(Set<TestedVersion> expected) {
            return TestedVersion.sameSet(versions,expected);
        }
        boolean applies(Target target) {return environment.equals(target.environment) && configuration.equals(target.configuration);}
    }
    record Item(String scenario,String gate,List<Source> approvals,String code,String fingerprint,Source implementation) {}
    record Report(String sha,List<Item> items,List<TestResult> tests,List<Source> releases,List<Source> deployments,Map<String,List<String>> acceptance) {}
    record Requirement(String text,List<String> dependencies,Set<MergeRequestId> merges,boolean incomplete) {
        Requirement(String text,List<String> dependencies) {this(text,dependencies,Set.of(),false);}
    }
    record Change(String path,String diff) {}
    record Finding(String status,String path,String quote) {}
    private final GitLab git;
    private final ApprovalHistory approvals;
    private final DecisionInquiry worker;
    private final ObjectMapper json;
    private final ModelTrace traces;
    private final TransactionTemplate accounting;
    TaskInvestigation(GitLab git,ApprovalHistory approvals,DecisionInquiry worker,ObjectMapper json,
                      ModelTrace traces,DeliveryDatabase data) {
        this.traces=traces;
        accounting=new TransactionTemplate(data.tx.getTransactionManager());
        accounting.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        this.git=git;this.approvals=approvals;this.worker=worker;this.json=json;
    }
    static String issuePath(Target t) {return GitLab.project(t.repository)+"/issues/"+t.issue;}
    String base(Target t) {return git.host+"/"+t.repository+"/-/";}
    static List<Requirement> requirements(JsonNode issue,Collection<SelectedMerge> selected,boolean starting) {
        return requirements(issue.path("description").asText(),selected,starting);
    }
    static List<Requirement> requirements(String body,Collection<SelectedMerge> selected,boolean starting) {
        var repositories=new HashMap<String,Long>();
        var locked=new HashSet<MergeRequestId>();
        for(var merge:selected) {
            repositories.put(merge.repository(),merge.repositoryId());
            locked.add(merge.id());
        }
        var result=new ArrayList<Requirement>();
        for(String line:body.lines().toList()) {
            var match=Pattern.compile("^\\s*[-*] \\[[ xX]\\] (.+?)(?:（MR：([^）]+)）)?(?:（依赖：([^）]+)）)?\\s*$").matcher(line);
            if(!match.matches()) continue;
            var merges=new HashSet<MergeRequestId>();
            boolean incomplete=false;
            for(String name:names(match.group(2))) {
                int separator=name.lastIndexOf('!');
                Long repository=separator<0?null:repositories.get(name.substring(0,separator));
                int mr=0;
                try {mr=Integer.parseInt(name.substring(separator+1));}
                catch(NumberFormatException ignored) { /* An invalid reference cannot narrow the scope. */ }
                if(repository==null || !locked.contains(new MergeRequestId(repository,mr))) incomplete=true;
                else merges.add(new MergeRequestId(repository,mr));
            }
            if(incomplete && starting) throw new ResponseStatusException(CONFLICT,"请补齐票据明确要求的合并请求");
            result.add(new Requirement(match.group(1).strip(),names(match.group(3)),merges,incomplete));
        }
        if(result.isEmpty() && !body.isBlank()) result.add(new Requirement(body.strip(),List.of()));
        if(result.isEmpty() || result.size()>100 || result.stream().map(Requirement::text).distinct().count()!=result.size())
            throw new ResponseStatusException(UNPROCESSABLE_ENTITY,"票据需要可区分的要求");
        return result;
    }
    private static List<String> names(String group) {
        return group==null?List.of():Arrays.stream(group.split("、")).map(String::strip).toList();
    }
    private List<Source> approval(Document doc,List<Document> versions,String requirement,Target target) {
        boolean covers=ManualMarkdown.evidenceLines(doc.text()).stream().anyMatch(line->
            requirement.equals(line.text().replaceFirst("^\\s*(?:[-*] (?:\\[[ xX]\\] )?)?","").strip()) &&
            EvidenceSearch.acceptsEnvironment(target.environment,line.heading(),line.text()));
        if(!covers) return List.of();
        var ref=doc.ref();
        var reviews=versions.stream().filter(d->d.ref().repository().equals(ref.repository()) && d.ref().mr()==ref.mr() && d.ref().path().equals(ref.path()) &&
            d.ref().blob().equals(ref.blob())).flatMap(d->d.reviews().stream()).distinct()
            .sorted(Comparator.comparing(GitLabTimeline.Review::at)).toList();
        var status=ApprovalHistory.documentStatus(reviews);
        if(status==null || !Set.of("approved","rules_met").contains(status.action())) return List.of();
        String mr=GitLab.mr(ref.repository(),ref.mr());
        return List.of(new Source(mr,doc.mrUrl(),"!"+ref.mr()),
            new Source(GitLab.file(ref.repository(),ref.path(),ref.sha()),doc.fileUrl(),requirement),
            new Source(mr+(status.action().equals("rules_met")?"/approval_state":"/approvals"),doc.mrUrl(),status.actor()+" · "+status.at(),
                new ApprovalProof(ref.mr(),status.sha(),ref.path(),ref.blob(),status.action(),status.actor(),status.at())));
    }
    boolean readable(ApprovalProof proof,List<Document> docs) {
        return docs.stream().filter(d->d.ref().mr()==proof.mr && d.ref().path().equals(proof.path) &&
            d.ref().blob().equals(proof.blob) && d.ref().sha().equals(proof.sha)).flatMap(d->d.reviews().stream())
            .anyMatch(r->r.action().equals(proof.action) && r.actor().equals(proof.actor) &&
                (r.at().equals(proof.at) || r.action().equals("rules_met")));
    }
    List<Document> readableApprovals(String project,String account,RepositorySync.Access access) {return approvals.documents(project,account,Instant.now(),null,access);}
    private boolean eligible(String name,Map<String,Requirement> requirements,Map<String,List<Source>> approved,Set<String> seen,Set<Source> proof) {
        var req=requirements.get(name);
        if(req==null || !seen.add(name) || approved.get(name).isEmpty()) return false;
        proof.addAll(approved.get(name));
        for(String dependency:req.dependencies) if(!eligible(dependency,requirements,approved,seen,proof)) return false;
        seen.remove(name);
        return true;
    }
    Report investigate(String task,String project,String account,Target t,RepositorySync.Access access,JsonNode issue,JsonNode merge,
                       String selected,Report previous) {
        var docs=DeliveryRuns.measure("retrieve-approvals",()->readableApprovals(project,account,access)).stream()
            .filter(d->d.context().issues().contains(t.issue) || d.ref().mr()==t.mr).toList();
        var requirements=requirements(issue,List.of(new SelectedMerge(access.id(),access.repository(),t.mr)),previous==null);
        return investigate(task,project,account,t,access,merge,selected,previous,new Ticket(t,access.token(),issue,docs,requirements),null);
    }
    Report investigate(String task,String project,String account,Target t,RepositorySync.Access access,JsonNode merge,String selected,Report previous,Ticket ticket,Set<String> scenarios) {
        var docs=ticket.documents;
        var token=access.token(); String mr=GitLab.mr(t.repository,t.mr);
        String sha=selected==null?merge.path("sha").asText():selected;
        if(!sha.matches("[0-9a-fA-F]{40}|[0-9a-fA-F]{64}")) throw new ResponseStatusException(BAD_REQUEST);
        var revisions=git.list(token,mr+"/versions");
        var rev=revisions.stream().filter(v->sha.equals(v.path("head_commit_sha").asText())).findFirst()
            .orElseThrow(()->new ResponseStatusException(CONFLICT,"无法定位目标 MR 版本"));
        Instant revisionAt=Instant.parse(rev.required("created_at").asText());
        Instant nextRevision=revisions.stream().map(v->Instant.parse(v.required("created_at").asText()))
            .filter(at->at.isAfter(revisionAt)).min(Comparator.naturalOrder()).orElse(Instant.MAX);
        String version=mr+"/versions/"+rev.required("id").asLong();
        var diffs=new ArrayList<Change>();
        var detail=git.get(token,version);
        boolean incomplete=detail.path("overflow").asBoolean() || detail.path("state").asText().equals("overflow");
        for(var d:detail.path("diffs")) {
            String path=d.path("new_path").asText(),diff=d.path("diff").asText();
            if(path.matches("(?i).*\\.(md|markdown)")) continue;
            incomplete |= d.path("too_large").asBoolean() || d.path("collapsed").asBoolean() || diff.isBlank();
            diffs.add(new Change(path,diff));
        }
        if(incomplete) diffs.clear();
        var latest=new LinkedHashMap<List<Object>,Document>();
        for(var doc:docs) latest.put(List.of(doc.ref().repository(),doc.ref().mr(),doc.ref().path()),doc);
        var required=new LinkedHashMap<String,Requirement>();
        var approved=new HashMap<String,List<Source>>();
        for(var req:ticket.requirements) {
            required.put(req.text,req);
            approved.put(req.text,latest.values().stream().map(d->approval(d,docs,req.text,t)).filter(p->!p.isEmpty()).findFirst().orElse(List.of()));
        }
        // Removing an unchecked requirement from an editable ticket cannot complete the original scope.
        if(previous!=null) for(var item:previous.items) if(!required.containsKey(item.scenario)) {
            required.put(item.scenario,new Requirement(item.scenario,List.of()));
            approved.put(item.scenario,List.of());
        }
        var items=new ArrayList<Item>();
        var pending=new ArrayList<String>();
        var cached=new HashMap<String,Finding>();
        var prior=new HashMap<String,Finding>();
        String fingerprint=digest(diffs.toString());
        for(var req:required.values()) {
            if(scenarios!=null && !scenarios.contains(req.text)) continue;
            var proofs=new LinkedHashSet<Source>();
            boolean ready=!req.incomplete && eligible(req.text,required,approved,new HashSet<>(),proofs);
            String gate=req.incomplete?"清单缺少必要的 MR，请复制为新草稿":ready?"已获批":approved.get(req.text).isEmpty()?"等待批准":"等待依赖项获批";
            items.add(new Item(req.text,gate,List.copyOf(proofs),"无法确定",fingerprint,null));
            if(!ready || diffs.isEmpty()) continue;
            if(previous!=null) previous.items.stream().filter(i->i.scenario.equals(req.text) &&
                i.approvals.equals(List.copyOf(proofs)) && i.implementation!=null && i.gate.equals("已获批")).findFirst().ifPresent(i->{
                    for(var change:diffs) if(codeUrl(t,previous.sha,change.path).equals(i.implementation.url) &&
                        change.diff.lines().anyMatch(line->line.startsWith("+") && line.substring(1).strip().equals(i.implementation.quote.strip()))) {
                        var finding=new Finding(i.code,change.path,i.implementation.quote);
                        if(fingerprint.equals(i.fingerprint)) cached.put(req.text,finding);
                        else if(!git.optional(token,i.implementation.endpoint).isNull()) prior.put(req.text,finding);
                    }
                });
            boolean unchangedUnknown=previous!=null && previous.items.stream().anyMatch(i->i.scenario.equals(req.text) &&
                i.approvals.equals(List.copyOf(proofs)) && i.implementation==null && fingerprint.equals(i.fingerprint) && i.gate.equals("已获批"));
            if(!cached.containsKey(req.text) && !unchangedUnknown) pending.add(req.text);
        }
        var tests=new LinkedHashSet<TestResult>();
        if(previous!=null) tests.addAll(previous.tests);
        var releases=new ArrayList<Source>();
        collectTests(ticket,sha,revisionAt,nextRevision,tests,releases);
        readJobs(t,token,sha,tests);
        var acceptance=new HashMap<String,List<String>>();
        var affected=new ArrayList<String>();
        var readable=tests.stream().filter(r->r.versions.isEmpty()).filter(r->readableTest(r.source.belongsTo(ticket.target.repository)?ticket.token:token,r)).toList();
        for(var item:items) {
            if(!item.gate.equals("已获批")) continue;
            var records=readable.stream().filter(r->r.scenario.equals(item.scenario) && r.matches(t,sha)).map(TestResult::key).toList();
            if(previous!=null && previous.sha.equals(sha) && previous.acceptance.containsKey(item.scenario) &&
                previous.acceptance.get(item.scenario).equals(records))
                acceptance.put(item.scenario,previous.acceptance.get(item.scenario));
            else affected.add(item.scenario);
        }
        boolean reuse=!cached.isEmpty() || !acceptance.isEmpty();
        if(!pending.isEmpty() || !affected.isEmpty()) {
            var decision=analyze(task,account,reuse,trace->worker.investigateDelivery(trace,project,account,pending,diffs,affected,readable.stream().filter(r->affected.contains(r.scenario))
                .map(TestResult::identity).toList(),Map.of("sha",sha,"environment",t.environment,"configuration",t.configuration),prior));
            cached.putAll(decision.findings());
            acceptance.putAll(decision.acceptance());
        } else if(reuse) {
            var cache=trace(task,account);
            cache.stage("delivery-cache-hit");
            cache.finish("complete",false,List.of());
        }
        items.replaceAll(i->{
            Finding f=cached.get(i.scenario);
            if(f==null && pending.contains(i.scenario)) return new Item(i.scenario,i.gate,i.approvals,"无法确定","",null);
            if(f==null || !Set.of("符合","缺口").contains(f.status) || f.quote==null || f.quote.isBlank()) return i;
            var change=diffs.stream().filter(d->d.path.equals(f.path) && d.diff.lines().filter(line->line.startsWith("+") && !line.startsWith("+++"))
                .map(line->line.substring(1).strip()).anyMatch(line->!line.isEmpty() && line.equals(f.quote.strip()))).findFirst();
            if(change.isEmpty()) return i;
            return new Item(i.scenario,i.gate,i.approvals,f.status,fingerprint,new Source(version,codeUrl(t,sha,f.path),f.quote));
        });
        return new Report(sha,List.copyOf(items),List.copyOf(tests),releases,deployments(t,token,sha),acceptance);
    }
    private void collectTests(Ticket ticket,String sha,Instant revisionAt,Instant nextRevision,
                              Set<TestResult> tests,List<Source> releases) {
        var t=ticket.target;
        var token=ticket.token;
        var issue=ticket.issue;
        readNotes(t,token,issue,t.issue,sha,revisionAt,nextRevision,true,tests,releases);
        for(var link:git.optionalList(token,issuePath(t)+"/links")) {
            int linked=link.path("iid").asInt();
            if(linked<=0 || !issue.hasNonNull("project_id") || issue.path("project_id").asLong()!=link.path("project_id").asLong(-1)) continue;
            var other=git.optional(token,GitLab.project(t.repository)+"/issues/"+linked);
            if(!other.isNull()) readNotes(t,token,other,linked,sha,Instant.MIN,Instant.MAX,false,tests,releases);
        }
    }

    private ModelTrace.Run trace(String task,String account) {
        return traces.begin("delivery",task,Objects.toString(DeliveryRuns.id(),task)).owner(account);
    }
    private DecisionInquiry.Judgement analyze(String task,String account,boolean reuse,
            java.util.function.Function<ModelTrace.Run,DecisionInquiry.Judgement> work) {
        var trace=trace(task,account);
        if(reuse) trace.stage("delivery-cache-hit");
        boolean complete=false;
        try {
            var result=DeliveryRuns.measure("python-worker",()->work.apply(trace));
            complete=true;
            return result;
        } finally {
            // A report rollback cannot undo model traffic already sent.
            boolean ok=complete;
            accounting.executeWithoutResult(tx->trace.finish(ok?"complete":"failed",!ok,List.of()));
        }
    }

    // A reader can contribute new evidence for this revision without replacing the owner's
    // approval history, implementation findings or reports that the reader cannot see.
    Report refreshTests(String task,String project,String account,Target t,GitLab.Token token,JsonNode issue,Report previous) {
        var tests=new LinkedHashSet<>(previous.tests);
        collectTests(new Ticket(t,token,issue,List.of(),List.of()),previous.sha,Instant.MIN,Instant.MAX,tests,new ArrayList<>());
        readJobs(t,token,previous.sha,tests);
        var additions=tests.stream().filter(r->!previous.tests.contains(r) && r.matches(t,previous.sha))
            .filter(r->previous.acceptance.containsKey(r.scenario)).filter(r->readableTest(token,r)).toList();
        if(additions.isEmpty()) return previous;
        var scenarios=additions.stream().map(TestResult::scenario).distinct().toList();
        var decision=analyze(task,account,false,trace->worker.investigateDelivery(trace,project,account,List.of(),List.of(),scenarios,
            additions.stream().map(TestResult::identity).toList(),Map.of("sha",previous.sha,"environment",t.environment,
                "configuration",t.configuration),Map.of()));
        var accepted=new HashMap<>(previous.acceptance);
        var all=new ArrayList<>(previous.tests);
        for(var test:additions) {
            if(!decision.acceptance().getOrDefault(test.scenario,List.of()).contains(test.key())) continue;
            var keys=new ArrayList<>(accepted.get(test.scenario));
            keys.add(test.key());
            accepted.put(test.scenario,List.copyOf(keys));
            all.add(test);
        }
        return new Report(previous.sha,previous.items,all,previous.releases,previous.deployments,accepted);
    }
    private boolean readableTest(GitLab.Token token,TestResult result) {
        var live=git.optional(token,result.source.endpoint);
        return result.source.matches(live);
    }
    List<Source> deployments(Target t,GitLab.Token token,String sha) {
        var deployments=new ArrayList<Source>();
        for(var d:git.optionalList(token,GitLab.project(t.repository)+"/deployments?environment="+GitLab.encode(t.environment)+"&status=success&sha="+sha)) {
            if(sha.equals(d.path("sha").asText()) && t.environment.equals(d.path("environment").path("name").asText()) && "success".equals(d.path("status").asText())) {
                long number=d.path("id").asLong();
                deployments.add(new Source(GitLab.project(t.repository)+"/deployments/"+number,base(t)+"environments/"+d.path("environment").path("id").asLong()+"/deployments/"+d.path("iid").asLong(number),"部署 #"+number));
            }
        }
        return deployments;
    }
    private String codeUrl(Target t,String sha,String path) {
        return base(t)+"blob/"+sha+"/"+Arrays.stream(path.split("/")).map(GitLab::encode).collect(java.util.stream.Collectors.joining("/"));
    }
    private void readNotes(Target t,GitLab.Token token,JsonNode issue,int iid,String sha,Instant revisionAt,Instant nextRevision,boolean primary,Set<TestResult> tests,List<Source> releases) {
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
                (body.matches("(?s).*[0-9a-f]{40}.*")?body.contains(sha):Instant.parse(note.get("created_at").asText()).isBefore(nextRevision)))
                releases.add(new Source(endpoint+"/"+id,url,body));
        }
    }
    // Live job artifacts can warn about contradictions, but cannot amend the signed report.
    List<TestResult> jobs(Target target,GitLab.Token token,String sha) {
        var tests=new LinkedHashSet<TestResult>();
        readJobs(target,token,sha,tests);
        return tests.stream().filter(test->test.matches(target,sha)).toList();
    }
    private void readJobs(Target t,GitLab.Token token,String sha,Set<TestResult> tests) {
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
                            if(validCorrection(entry,correction,tests) && sha.equals(entry.path("sha").asText()) && row.path("scenario").equals(entry.path("scenario")) &&
                                row.path("environment").equals(entry.path("environment")) && row.path("configuration").equals(entry.path("configuration")) && correction.equals(entry.path("correction")))
                                log=new Source(logPath,base(t)+"jobs/"+id+"/artifacts/file/delivery-trace.json",entry.toString());
                        }
                    }
                    addTest(row,sha,new Source(endpoint,base(t)+"jobs/"+id+"/artifacts/file/delivery-tests.json",
                        "流水线 #"+pipelineId+" · 构建 #"+id+" · "+row.toString()),tests,log);
                }
            }
        }
    }
    private static boolean validCorrection(JsonNode entry,JsonNode correction,Set<TestResult> tests) {
        String event=entry.path("observation").asText(),actual=entry.path("actualSubject").asText();
        if(event.isBlank() || actual.isBlank()) return false;
        return tests.stream().anyMatch(r->r.outcome.equals("fail") && r.observation.equals(event) && !r.subject.isBlank() &&
            !r.subject.equals(actual) && digest(r.source.url+"\n"+r.source.quote).equals(correction.path("report").asText()));
    }
    private void addTest(JsonNode row,String sha,Source source,Set<TestResult> tests,Source log) {
        String scenario=row.path("scenario").asText(),env=row.path("environment").asText(),result=row.path("result").asText();
        if(!row.path("scenario").isTextual() || !row.path("environment").isTextual() ||
            (row.has("configuration") && !row.get("configuration").isTextual()) ||
            scenario.isBlank() || env.isBlank() || !Set.of("pass","fail").contains(result)) return;
        var versions=new ArrayList<TestedVersion>();
        if(row.has("versions")) {
            if(!row.get("versions").isArray() || row.get("versions").size()<2) return;
            for(var v:row.get("versions")) {
                if(!v.path("repositoryId").isIntegralNumber() || !v.path("repositoryId").canConvertToLong() ||
                    !v.path("mr").isIntegralNumber() || !v.path("mr").canConvertToInt() ||
                    !v.path("sha").isTextual() || !v.path("sha").asText().matches("[0-9a-f]{40}|[0-9a-f]{64}")) return;
                versions.add(new TestedVersion(v.get("repositoryId").asLong(),v.get("mr").asInt(),v.get("sha").asText()));
            }
        }
        if((versions.isEmpty() || !sha.isEmpty()) && !sha.matches("[0-9a-f]{40}|[0-9a-f]{64}")) return;
        if(row.has("sha") && !sha.equals(row.get("sha").textValue())) return;
        tests.add(new TestResult(scenario,sha,env,row.path("configuration").asText(""),result,source,log==null?null:row.path("correction").path("report").asText(),row.path("observation").asText(),row.path("subject").asText(),log,versions));
    }
}
