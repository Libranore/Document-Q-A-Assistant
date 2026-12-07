package local.workspace.delivery;

import com.fasterxml.jackson.core.type.TypeReference;
import jakarta.servlet.http.HttpServletRequest;
import java.time.*;
import local.workspace.ManualMarkdown;
import java.util.*;
import java.util.regex.Pattern;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;
import static local.workspace.delivery.ApprovalHistory.*;

@RestController
@RequestMapping("/api/projects/{id}")
@ConditionalOnProperty(name="delivery.jdbc-url")
class ProjectQuestions {
    record Question(String question,String asOf,ProjectEvidence.Scope scope) {}
    record Citation(String path,String sha,String href,String quote,String label) {
        Citation(String path,String sha,String href) {this(path,sha,href,"","原文及批准记录");}
        Citation located(Document doc) {
            String text=doc.text().strip();
            String kind=doc.ref().note()!=null?"开发通知":ProjectEvidence.local(doc.ref())?"版本原文":
                ProjectEvidence.ticket(doc.ref())?"票据原文":"原文及批准记录";
            return new Citation(path,sha,href,text.substring(0,Math.min(160,text.length())),kind);
        }
    }
    record Chat(String id,String question,String answer,List<Citation> citations,String scope,InquiryRuns.Progress run,List<DeliveryTasks.Citation> deliverySources) {
        Chat(String id,String question,String answer,List<Citation> citations,String scope,InquiryRuns.Progress run) {
            this(id,question,answer,citations,scope,run,List.of());
        }
    }
    record Evidence(Document document,List<Document> history) {}
    private final PrivateProjects projects;
    private final DeliveryDatabase data;
    private final ApprovalHistory history;
    private final ProjectEvidence evidence;
    private final CandidateSearch search;
    private final RepositorySync sync;
    private final InquiryRuns runs;
    private static final DecisionInquiry.Plan DEFAULT_PLAN=new DecisionInquiry.Plan("","","decision");
    private final DeliveryTasks tasks;
    ProjectQuestions(PrivateProjects projects,DeliveryDatabase data,ApprovalHistory history,RepositorySync sync,InquiryRuns runs,ProjectEvidence evidence,CandidateSearch search,DeliveryTasks tasks) {
        this.tasks=tasks;
        this.projects=projects; this.data=data; this.history=history; this.sync=sync; this.runs=runs; this.evidence=evidence; this.search=search;
    }
    private static Instant cutoff(Question input) {
        String value=input.asOf;
        if(value==null || value.isBlank()) {
            var match=Pattern.compile("(\\d{4})[-年](\\d{1,2})[-月](\\d{1,2})日?").matcher(input.question);
            if(!match.find()) return Instant.now();
            value="%s-%02d-%02d".formatted(match.group(1),Integer.parseInt(match.group(2)),Integer.parseInt(match.group(3)));
        }
        try {
            Instant date=value.contains("T")?Instant.parse(value):LocalDate.parse(value).plusDays(1)
                .atStartOfDay(ZoneId.of("Asia/Shanghai")).toInstant().minusNanos(1);
            return date.isAfter(Instant.now())?Instant.now():date;
        } catch(DateTimeException e) {throw new ResponseStatusException(BAD_REQUEST);}
    }
    private List<Citation> citations(String id,String chat,List<Reference> refs) {
        var result=new ArrayList<Citation>();
        for(var ref:refs) result.add(new Citation(ref.path(),ref.sha(),"/api/projects/"+id+"/conversations/"+chat+"/evidence/"+EvidenceSearch.digest(sync.encode(ref))));
        return result;
    }
    @PostMapping(value="/questions",consumes="application/json")
    Chat ask(@PathVariable String id,@RequestBody Question input,HttpServletRequest request) {
        String account=Accounts.current(request);
        projects.require(id,account);
        if(input.question==null || input.question.isBlank() || input.question.length()>500) throw new ResponseStatusException(BAD_REQUEST);
        var scope=input.scope==null?ProjectEvidence.Scope.ALL:input.scope;
        if((input.asOf==null || input.asOf.isBlank()) && input.question.matches("(?s).*(上线了吗|上线了[吗么]|是否已上线|实际部署了吗|部署了吗).*") &&
            !input.question.matches("(?s).*\\d{4}[-年].*")) {
            var refs=tasks.lookup(id,account,scope);
            if(!refs.isEmpty()) {
                String key=UUID.randomUUID().toString();
                data.db.update("insert into delivery_chat values(?,?,?,?,?,?)",key,id,account,input.question,Instant.now().toString(),
                    sync.encode(Map.of("deliveryTasks",refs,"scope",scope)));
                return conversation(id,key,request);
            }
        }
        String key=runs.create(id,account,input.question,cutoff(input),scope,input.asOf==null || input.asOf.isBlank());
        runs.advance(id,key,account);
        return conversation(id,key,request);
    }
    @PostMapping("/conversations/{key}/resume")
    Chat resume(@PathVariable String id,@PathVariable String key,HttpServletRequest request) {
        String account=Accounts.current(request);
        saved(id,key,account);
        if(runs.progress(key).status().equals("paused")) runs.advance(id,key,account);
        return conversation(id,key,request);
    }
    @GetMapping("/conversations")
    List<InquiryRuns.Entry> unfinished(@PathVariable String id,HttpServletRequest request) {
        String account=Accounts.current(request);
        projects.require(id,account);
        return runs.unfinished(id,account);
    }
    record Match(String path,String version,String passage,String href,double score,String business) {}
    record Results(String config,String scope,int readable,int matched,List<Match> hits,CandidateSearch.Metrics metrics) {}
    private static String identity(Reference ref) {
        int number=switch(ref.kind()) {
            case MERGE_REQUEST -> ref.mr();
            case ISSUE -> -ref.sourceNumber();
            case SHARED,PERSONAL -> ref.sourceNumber();
        };
        return identity(ref,number);
    }
    private static String identity(Reference ref,int number) {
        return EvidenceSearch.digest(ref.repository()+"|"+number+"|"+ref.blob()+"|"+ref.sha()+"|"+ref.path());
    }
    @GetMapping("/search")
    Results find(@PathVariable String id,@RequestParam String q,@RequestParam(required=false) String branch,
                 @RequestParam(required=false) Integer mr,@RequestParam(required=false) Integer issue,
                 @RequestParam(required=false) String business,@RequestParam(defaultValue="true") boolean cache,HttpServletRequest request) {
        String account=Accounts.current(request);
        if(q.isBlank() || q.length()>500) throw new ResponseStatusException(BAD_REQUEST);
        var scope=new ProjectEvidence.Scope(branch,mr,issue,business);
        var sources=evidence.sources(id,account,Instant.now(),null);
        var docs=evidence.scoped(id,sources,scope);
        var ranked=search.rank(q,new DecisionInquiry.Plan("",EvidenceSearch.environment(q),"decision"),docs,
            new CandidateSearch.Scope(id,account,"current",sources.online(),scope),cache);
        var hits=ranked.hits();
        var matches=hits.stream().map(hit->{
            var doc=hit.document();var ref=doc.ref();
            String href="/api/projects/"+id+"/evidence/"+identity(ref)+"?start="+ref.start()+"&end="+ref.end();
            if(ProjectEvidence.local(ref)) href+="&origin="+ref.repository()+"&document="+ref.blob()+"&version="+ref.sourceNumber();
            if(ProjectEvidence.ticket(ref)) href+="&origin=issue&version="+ref.sourceNumber()+"&revision="+ref.sha();
            return new Match(ref.path(),ref.sha(),doc.text(),href,hit.score(),businessLabel(doc));
        }).toList();
        return new Results(EvidenceSearch.CONFIG,scope.label()+" · "+sources.visibility(),docs.size(),hits.size(),matches,ranked.metrics());
    }
    private static String businessLabel(Document doc) {
        if(!doc.context().modules().isEmpty()) return String.join("、",doc.context().modules());
        return doc.text().matches("(?s).*(项目通用|全项目|所有模块).*")?"项目通用":"适用范围未明";
    }
    @GetMapping("/evidence/{digest}")
    Evidence direct(@PathVariable String id,@PathVariable String digest,@RequestParam int start,@RequestParam int end,@RequestParam(required=false) String origin,
                    @RequestParam(required=false) UUID document,@RequestParam(required=false) Integer version,@RequestParam(required=false) String revision,HttpServletRequest request) {
        String account=Accounts.current(request);
        Reference pinned=null;
        if("issue".equals(origin)) {
            if(version==null || version<=0 || revision==null || !revision.matches("[a-f0-9]{64}")) throw new ResponseStatusException(BAD_REQUEST);
            pinned=Reference.issue("",version,revision,"",null);
        } else if(origin!=null) {
            if(!Set.of("shared","personal").contains(origin) || document==null || version==null) throw new ResponseStatusException(BAD_REQUEST);
            pinned=Reference.manual(origin.equals("personal")?SourceKind.PERSONAL:SourceKind.SHARED,document.toString(),version,"",null);
        }
        var docs=evidence.sources(id,account,Instant.now(),pinned).documents();
        var doc=docs.stream().filter(d->(identity(d.ref()).equals(digest) || identity(d.ref(),d.ref().mr()).equals(digest))).findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
        return new Evidence(slice(doc,doc.ref().range(start,end)),List.of());
    }
    @PostMapping("/index/rebuild")
    Map<String,Object> rebuild(@PathVariable String id,HttpServletRequest request) {
        String account=Accounts.current(request);
        projects.owner(id,account);
        var docs=evidence.sources(id,account,Instant.now(),null).documents();
        search.rebuild(id,docs);
        return Map.of("config",EvidenceSearch.CONFIG,"versions",docs.size());
    }
    @GetMapping("/businesses")
    List<ProjectEvidence.Business> businesses(@PathVariable String id,HttpServletRequest request) {
        String account=Accounts.current(request);
        var visible=evidence.businesses(id,evidence.sources(id,account,Instant.now(),null));
        return projects.require(id,account).creator().equals(account)?visible:visible.stream().filter(b->!b.excluded()).toList();
    }
    record Decision(Document document,String status,String business) {}
    @GetMapping("/decisions")
    List<Decision> decisions(@PathVariable String id,@RequestParam(required=false) String business,HttpServletRequest request) {
        String account=Accounts.current(request);
        var sources=evidence.sources(id,account,Instant.now(),null);
        var result=new ArrayList<Decision>();
        for(var doc:evidence.scoped(id,sources,new ProjectEvidence.Scope("",null,null,business))) {
            var approval=ApprovalHistory.documentStatus(doc.reviews());
            for(var range:doc.context().ranges()) {
                if(!doc.context().accepts(range.start())) continue;
                var passage=slice(doc,doc.ref().range(range.start(),range.end()));
                result.add(new Decision(passage,approval==null?"待确认":ApprovalHistory.label(approval),businessLabel(passage)));
            }
        }
        return result;
    }
    @PutMapping("/businesses")
    ProjectEvidence.Business edit(@PathVariable String id,@RequestBody ProjectEvidence.Business business,HttpServletRequest request) {
        evidence.edit(id,Accounts.current(request),business); return business;
    }
    private record Saved(String question,Instant cutoff,DecisionInquiry.Investigation result) {}
    private DecisionInquiry.Investigation decode(String payload) {
        var tree=sync.decode(payload,new TypeReference<com.fasterxml.jackson.databind.JsonNode>(){});
        if(tree.has("plan")) return sync.decode(payload,new TypeReference<DecisionInquiry.Investigation>(){});
        var oldAnswer=sync.decode(payload,new TypeReference<Answer>(){});
        return new DecisionInquiry.Investigation(DEFAULT_PLAN,oldAnswer);
    }
    private Saved saved(String id,String key,String account) {
        projects.require(id,account);
        return data.db.query("select question,cutoff,payload from delivery_chat where project=? and account=? and id=?",
            (r,i)->new Saved(r.getString(1),Instant.parse(r.getString(2)),decode(r.getString(3))),id,account,key)
            .stream().findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
    }
    private record View(Saved saved,InquiryRuns.Progress run) {}
    @GetMapping("/conversations/{key}") Chat conversation(@PathVariable String id,@PathVariable String key,HttpServletRequest request) {
        String account=Accounts.current(request);
        projects.require(id,account);
        var payload=data.db.query("select question,payload from delivery_chat where project=? and account=? and id=?",
            (r,i)->List.of(r.getString(1),r.getString(2)),id,account,key).stream().findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
        var tree=sync.decode(payload.get(1),new TypeReference<com.fasterxml.jackson.databind.JsonNode>(){});
        if(tree.has("deliveryTasks")) {
            var refs=sync.decode(tree.get("deliveryTasks").toString(),new TypeReference<List<DeliveryTasks.AnswerRef>>(){});
            var answer=tasks.answer(id,account,refs);
            return new Chat(key,payload.get(0),answer.text(),List.of(),"交付任务",runs.progress(key),answer.sources());
        }
        var view=data.tx.execute(tx->{
            projects.require(id,account);
            data.db.queryForList("select chat from delivery_inquiry where chat=? and exists(select 1 from delivery_chat where id=chat and project=? and account=?) for update",String.class,key,id,account);
            return new View(saved(id,key,account),runs.progress(key));
        });
        var saved=view.saved;
        var original=saved.result.answer();
        var scope=saved.result.scope()==null?ProjectEvidence.Scope.ALL:saved.result.scope();
        var sources=evidence.sources(id,account,saved.cutoff,null);
        var readable=new ArrayList<Document>();
        var remaining=new ArrayList<Citation>();
        var links=citations(id,key,original.citations());
        for(int i=0;i<original.citations().size();i++) {
            var ref=original.citations().get(i);
            var version=lookup(id,account,saved.cutoff,sources,ref);
            if(version.isPresent()) {
                if(!readable.contains(version.get())) readable.add(version.get());
                remaining.add(links.get(i));
            }
        }
        String text=original.text();
        boolean partial=original.text().isEmpty() && !view.run.status().equals("complete");
        if(partial) text=remaining.isEmpty()?"尚无已核实的可读原文。":"已找到相关原文，待核对问题范围。";
        else if(!original.citations().isEmpty()) {
            var stillVisible=new ProjectEvidence.Sources(readable,sources.online(),sources.roots());
            var hits=search.rank(saved.question,saved.result.plan(),evidence.scoped(id,stillVisible,scope),
                new CandidateSearch.Scope(id,account,saved.cutoff.toString(),sources.online(),scope),true).hits();
            var checked=history.answer(saved.question,saved.result.plan(),hits,saved.cutoff);
            if(remaining.isEmpty()) text="这部分资料目前无权查看或依据已更新。";
            else {
                text=checked.text();
                if(remaining.size()!=original.citations().size()) text+="\n这部分资料目前无权查看。";
                remaining.removeIf(link->checked.citations().stream().noneMatch(ref->ref.sameVersion(original.citations().get(links.indexOf(link)))));
            }
        }
        var located=remaining.stream().map(link->{
            var ref=original.citations().get(links.indexOf(link));
            var doc=readable.stream().filter(d->ref.sameVersion(d.ref())).findFirst().orElseThrow();
            return link.located(slice(doc,ref));
        }).toList();
        if(partial) for(var link:located) text+="\n"+link.quote();
        return new Chat(key,saved.question,text,located,scope.label()+" · "+sources.visibility(),view.run);
    }
    private Optional<Document> lookup(String id,String account,Instant at,ProjectEvidence.Sources sources,Reference ref) {
        var docs=ProjectEvidence.local(ref)?evidence.sources(id,account,at,ref).documents():sources.documents();
        return docs.stream().filter(d->ref.sameVersion(d.ref()) && (ref.note()==null || d.reviews().stream().anyMatch(r->r.note().equals(ref.note())))).findFirst();
    }
    private static Document slice(Document doc,Reference ref) {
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
    @GetMapping("/conversations/{key}/evidence/{index}")
    Evidence evidence(@PathVariable String id,@PathVariable String key,@PathVariable String index,@RequestParam(defaultValue="false") boolean expand,HttpServletRequest request) {
        String account=Accounts.current(request);
        var saved=saved(id,key,account);
        var refs=saved.result.answer().citations();
        Reference ref;
        if(index.matches("[0-9]{1,9}")) {
            int position=Integer.parseInt(index);
            if(position>=refs.size()) throw new ResponseStatusException(NOT_FOUND);
            ref=refs.get(position);
        } else ref=refs.stream().filter(r->EvidenceSearch.digest(sync.encode(r)).equals(index))
            .findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
        var docs=evidence.sources(id,account,saved.cutoff,ref).documents();
        var doc=docs.stream().filter(d->ref.sameVersion(d.ref())).findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
        var versions=expand && !ProjectEvidence.local(ref) && !ProjectEvidence.ticket(ref)?
            history.documents(id,account,Instant.now(),ref.path()):List.<Document>of();
        return new Evidence(slice(doc,ref),versions);
    }
}
