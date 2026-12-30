package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;
import static local.workspace.delivery.ApprovalHistory.*;
import static local.workspace.delivery.ProjectEvidence.slice;
import local.workspace.delivery.ProjectEvidence.Evidence;

@RestController
@RequestMapping("/api/projects/{id}")
@ConditionalOnProperty(name="delivery.jdbc-url")
class ProjectSearch {
    private final PrivateProjects projects;
    private final ProjectEvidence evidence;
    private final CandidateSearch search;

    ProjectSearch(PrivateProjects projects,ProjectEvidence evidence,CandidateSearch search) {
        this.projects=projects;
        this.evidence=evidence;
        this.search=search;
    }
    record Match(String path,String version,String passage,String href,double score,String business,String repository,Long repositoryId,int mr,Map<String,Integer> ranks) {}
    record Results(String config,String scope,int readable,int matched,List<Match> hits,CandidateSearch.Metrics metrics,String keywordNotice,Map<String,String> coverage,boolean reranked) {}
    private static String identity(Reference ref) {
        int number=switch(ref.kind()) {
            case MERGE_REQUEST -> ref.mr();
            case ISSUE -> -ref.sourceNumber();
            case SHARED,PERSONAL -> ref.sourceNumber();
        };
        return identity(ref,number);
    }
    private static String identity(Reference ref,int number) {
        return EvidenceSearch.digest(ref.sourceKey()+"|"+number+"|"+ref.blob()+"|"+ref.sha()+"|"+ref.path());
    }
    @GetMapping("/search")
    Results find(@PathVariable String id,@RequestParam String q,@RequestParam(required=false) String branch,
                 @RequestParam(required=false) Integer mr,@RequestParam(required=false) Integer issue,
                 @RequestParam(required=false) Set<String> source,@RequestParam(required=false) String asOf,
                 @RequestParam(required=false) String business,@RequestParam(defaultValue="true") boolean cache,HttpServletRequest request) {
        String account=Accounts.current(request);
        if(q.isBlank() || q.length()>500) throw new ResponseStatusException(BAD_REQUEST);
        var scope=new ProjectEvidence.Scope(branch,mr,issue,business);
        var selection=ProjectEvidence.Selection.parse(source);
        var at=ProjectQuestions.cutoff(asOf);
        var sources=evidence.sources(id,account,at,null,selection);
        var docs=evidence.scoped(id,sources,scope);
        var ranked=search.rank(q,new DecisionInquiry.Plan("",EvidenceSearch.environment(q),"decision"),docs,
            new CandidateSearch.Scope(id,account,asOf==null?"current":asOf,sources.online(),scope),cache,
            ()->evidence.recheckRanked(id,account,sources));
        var hits=ranked.hits();
        var matches=hits.stream().map(hit->{
            var doc=hit.document();var ref=doc.ref();
            String href="/api/projects/"+id+"/evidence/"+identity(ref)+"?start="+ref.start()+"&end="+ref.end();
            if(ProjectEvidence.local(ref)) href+="&origin="+ref.repository()+"&document="+ref.blob()+"&version="+ref.sourceNumber();
            if(ProjectEvidence.ticket(ref)) href+="&origin=issue&version="+ref.sourceNumber()+"&revision="+ref.sha();
            Long repository=sources.repositories().get(ref.repository());
            if(repository!=null) href+="&repositoryId="+repository;
            if(asOf!=null && !asOf.isBlank()) href+="&asOf="+at;
            return new Match(ref.path(),ref.sha(),doc.text(),href,hit.score(),businessLabel(doc),ref.repository(),repository,ref.mr(),ranked.ranks().get(ref));
        }).toList();
        var labels=new ArrayList<String>();
        if(selection.local()) labels.add("本地资料");
        labels.addAll(sources.repositories().keySet());
        String range=selection.ids()==null?sources.visibility():labels.isEmpty()?"所选资料不可读":String.join("、",labels);
        return new Results(search.config(),scope.label()+" · "+range,docs.size(),hits.size(),matches,ranked.metrics(),ranked.notice(),ranked.coverage(),ranked.reranked());
    }
    private static String businessLabel(Document doc) {
        if(!doc.context().modules().isEmpty()) return String.join("、",doc.context().modules());
        return doc.text().matches("(?s).*(项目通用|全项目|所有模块).*")?"项目通用":"适用范围未明";
    }
    @GetMapping("/evidence/{digest}")
    Evidence direct(@PathVariable String id,@PathVariable String digest,@RequestParam int start,@RequestParam int end,@RequestParam(required=false) String origin,
                    @RequestParam(required=false) String asOf,@RequestParam(required=false) Long repositoryId,@RequestParam(required=false) UUID document,@RequestParam(required=false) Integer version,@RequestParam(required=false) String revision,HttpServletRequest request) {
        String account=Accounts.current(request);
        Reference pinned=null;
        if("issue".equals(origin)) {
            if(version==null || version<=0 || revision==null || !revision.matches("[a-f0-9]{64}")) throw new ResponseStatusException(BAD_REQUEST);
            pinned=Reference.issue("",repositoryId,version,revision,"",null);
        } else if(origin!=null) {
            if(!Set.of("shared","personal").contains(origin) || document==null || version==null) throw new ResponseStatusException(BAD_REQUEST);
            pinned=Reference.manual(origin.equals("personal")?SourceKind.PERSONAL:SourceKind.SHARED,document.toString(),version,"",null);
        }
        var docs=evidence.sources(id,account,ProjectQuestions.cutoff(asOf),pinned,
            repositoryId==null?ProjectEvidence.Selection.ALL:new ProjectEvidence.Selection(false,Set.of(repositoryId))).documents();
        var doc=docs.stream().filter(d->(identity(d.ref()).equals(digest) || identity(d.ref(),d.ref().mr()).equals(digest))).findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
        return new Evidence(slice(doc,doc.ref().range(start,end)),List.of());
    }
    @PostMapping("/index/rebuild")
    Map<String,Object> rebuild(@PathVariable String id,HttpServletRequest request) {
        String account=Accounts.current(request);
        projects.owner(id,account);
        var docs=evidence.searchable(id,account).documents();
        search.rebuild(id,docs);
        return Map.of("config",search.config(),"versions",docs.size());
    }
    @GetMapping("/businesses")
    List<ProjectEvidence.Business> businesses(@PathVariable String id,HttpServletRequest request) {
        String account=Accounts.current(request);
        var visible=evidence.businesses(id,evidence.searchable(id,account));
        return projects.require(id,account).creator().equals(account)?visible:visible.stream().filter(b->!b.excluded()).toList();
    }
    record ReviewEntry(String category,Reference ref,String text,String status,String business,String url,
                       String actor,java.time.Instant observed,String rules) {}
    record DecisionReview(List<String> businesses,List<ReviewEntry> entries,boolean partial) {}

    @GetMapping("/decision-review")
    DecisionReview review(@PathVariable String id,@RequestParam(required=false) String business,
                          @RequestParam(required=false) String asOf,HttpServletRequest request) {
        String account=Accounts.current(request);
        if(business!=null && business.length()>120) throw new ResponseStatusException(BAD_REQUEST);
        var sources=evidence.decisionSources(id,account,asOf);
        var businesses=evidence.businesses(id,sources).stream().filter(b->!b.excluded())
            .map(ProjectEvidence.Business::name).distinct().sorted().toList();
        var entries=new ArrayList<ReviewEntry>();
        var notes=new HashSet<String>();
        var scope=new ProjectEvidence.Scope("",null,null,business);
        for(var doc:evidence.scoped(id,sources,scope)) {
            var ref=doc.ref();
            boolean merge=ref.kind()==SourceKind.MERGE_REQUEST;
            var state=merge?documentStatus(doc.reviews()):null;
            boolean approved=state!=null && Set.of("approved","rules_met").contains(state.action());
            String text=doc.text();
            if(business!=null && !business.isBlank()) {
                text=doc.context().ranges().stream().filter(range->doc.context().accepts(range.start()))
                    .map(range->doc.text().substring(range.start(),range.end()))
                    .collect(java.util.stream.Collectors.joining("\n"));
            }
            String label=business==null || business.isBlank()?businessLabel(doc):business;
            String status=merge?(state==null?"未确认整体批准":label(state)):
                ref.kind()==SourceKind.ISSUE?"需求版本":"项目资料";
            entries.add(new ReviewEntry(!merge?"original":approved?"approved":"proposal",ref,text,status,label,
                doc.fileUrl(),state==null?"":state.actor(),state==null?null:state.at(),state==null?"":state.rules()));
            // Discussion and suggestions remain separate even on an approved revision.
            for(var event:doc.reviews()) {
                if(!Set.of("discussion","suggestion").contains(event.action())) continue;
                String url=doc.mrUrl()+"#note_"+event.note();
                if(notes.add(url)) entries.add(new ReviewEntry("proposal",ref.notice(event.note()),event.rules(),
                    event.action().equals("discussion")?"讨论意见":"修改建议",label,url,event.actor(),event.at(),""));
            }
        }
        projects.require(id,account);
        entries.sort(Comparator.comparing((ReviewEntry e)->e.ref().at()).reversed()
            .thenComparing(e->e.ref().repository()).thenComparing(e->e.ref().path()).thenComparing(e->e.ref().blob()));
        return new DecisionReview(businesses,entries,sources.partial());
    }

    record Decision(Document document,String status,String business) {}
    @GetMapping("/decisions")
    List<Decision> decisions(@PathVariable String id,@RequestParam(required=false) String business,HttpServletRequest request) {
        String account=Accounts.current(request);
        var sources=evidence.searchable(id,account);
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
}
