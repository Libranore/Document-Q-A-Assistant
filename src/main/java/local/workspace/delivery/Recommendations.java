package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import java.time.Instant;
import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static local.workspace.delivery.ApprovalHistory.*;
import static local.workspace.delivery.ProjectEvidence.*;
import static org.springframework.http.HttpStatus.*;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
class Recommendations {
    // Receive identifiers only. Unsent questions are matched in the browser.
    record Input(String project,String conversationId,Scope scope,String asOf,Page page,String mode,List<Material> references) {}
    record Suggestion(Object item,String label,String group,String reason) {}
    record Result(List<Suggestion> items,boolean partial) {}

    private final PrivateProjects projects;
    private final ProjectQuestions questions;
    private final ProjectEvidence evidence;
    private final CandidateSearch search;

    Recommendations(PrivateProjects projects,ProjectQuestions questions,ProjectEvidence evidence,CandidateSearch search) {
        this.projects=projects;
        this.questions=questions;
        this.evidence=evidence;
        this.search=search;
    }

    private static Scope effective(Input input,Scope last) {
        var requested=input.scope;
        if(input.references!=null || input.mode!=null) {
            if(requested!=null || input.mode==null) throw new ResponseStatusException(BAD_REQUEST);
            requested=new Scope(null,null,null,null,null,null,null,input.mode,null,input.references);
        }
        if(input.page!=null && requested==null && last==null)
            return new Scope(null,null,null,null,null,null,List.of(input.page),"prefer",null,null);
        if(last==null) return Objects.requireNonNullElse(requested,Scope.ALL);
        if(requested==null || requested.equals(last)) return last;
        if(last.mode()!=null && (requested.mode()==null || requested.strict() &&
                (!last.pages().equals(requested.pages()) || !last.merges().equals(requested.merges()))))
            throw new ResponseStatusException(BAD_REQUEST);
        if(last.mode()==null && (last.repositoryId()!=null || last.mr()!=null || last.issue()!=null ||
                last.path()!=null || !last.pages().isEmpty() || last.branch()!=null && !last.branch().isBlank() ||
                last.business()!=null && !last.business().isBlank())) throw new ResponseStatusException(BAD_REQUEST);
        return requested;
    }

    @PostMapping("/api/workbench/recommendations")
    Result recommend(@RequestBody Input input,HttpServletRequest request) {
        String project=input.project, account=Accounts.current(request);
        if(project==null || project.isBlank()) throw new ResponseStatusException(BAD_REQUEST);
        var membership=projects.require(project,account);
        var previous=input.conversationId==null?null:questions.recommendationContext(project,input.conversationId,account);
        var scope=effective(input,previous==null?null:previous.scope());
        var at=previous!=null && previous.cutoff()!=null && (input.asOf==null || input.asOf.isBlank())
            ?previous.cutoff():ProjectQuestions.cutoff(input.asOf);
        // The same version-pinned read as questions, before even deriving the retrieval query.
        var sources=evidence.questionSources(project,account,at,scope);
        var docs=evidence.scoped(project,sources,scope).stream().filter(d->d.ref().kind()==SourceKind.SHARED ||
            d.ref().kind()==SourceKind.MERGE_REQUEST && d.ref().repositoryId()!=null).toList();
        var selected=docs.stream().filter(d->scope.selected(d.ref())).toList();
        String query=previous==null?"":previous.question();
        for(var doc:selected) query+=" "+doc.ref().path();
        for(var merge:scope.merges()) query+=" !"+merge.mr();
        if(query.isBlank()) query=scope.label();
        var plan=new DecisionInquiry.Plan("",EvidenceSearch.environment(query),"decision");
        var ranked=search.rank(query,plan,docs,new CandidateSearch.Scope(project,account,at.toString(),sources.online(),scope),false,
            ()->evidence.recheckRanked(project,account,sources));
        var choices=new LinkedHashMap<Object,Suggestion>();
        for(var doc:selected) add(choices,doc.ref(),"直接相关",input.page!=null && input.scope==null && previous==null
            ?"当前页面的指定版本":"已选资料，已核对指定版本");
        for(var doc:docs) {
            var ref=doc.ref();
            if(selected.stream().anyMatch(old->sameObject(old.ref(),ref) && !old.ref().sha().equals(ref.sha()) &&
                    !old.text().equals(doc.text())))
                add(choices,ref,"冲突","同一资料的其他版本，正文有差异，请核对适用范围");
        }
        for(var hit:ranked.hits()) {
            var ref=hit.document().ref();
            var routes=ranked.ranks().get(ref);
            if(routes.containsKey("relation")) add(choices,ref,"影响","与问题中的业务、票据或合并请求有关联");
            else if(routes.containsKey("semantic")) add(choices,ref,"直接相关","与问题或已选资料语义相近");
            else add(choices,ref,"直接相关",previous!=null?"匹配会话问题中的关键词":"匹配当前范围或资料名称");
        }
        for(var doc:docs) {
            var ref=doc.ref();
            if(scope.mr()!=null && ref.mr()==scope.mr()) add(choices,ref,"直接相关","当前范围的合并请求");
            else if(scope.issue()!=null && doc.context().issues().contains(scope.issue()))
                add(choices,ref,"影响","合并请求关联当前票据");
            else add(choices,ref,"补充",ref.kind()==SourceKind.SHARED?"当前项目内可读的共享文档":"当前范围内可读的合并请求");
        }
        var items=choices.values().stream().limit(24).toList();
        // GitLab access may change during a slow index call. Re-open just the returned commits.
        var merges=items.stream().map(Suggestion::item).filter(Merge.class::isInstance).map(Merge.class::cast).toList();
        for(int i=0;i<merges.size();i+=8) {
            var batch=merges.subList(i,Math.min(i+8,merges.size()));
            var verified=evidence.questionSources(project,account,at,new Scope(null,null,null,null,null,null,null,"strict",batch,null));
            if(!sources.repositories().entrySet().containsAll(verified.repositories().entrySet()))
                throw new ResponseStatusException(NOT_FOUND);
        }
        if(!membership.equals(projects.require(project,account))) throw new ResponseStatusException(NOT_FOUND);
        return new Result(items,sources.partial() || !ranked.notice().isBlank());
    }

    private static boolean sameObject(Reference a,Reference b) {
        return a.kind()==b.kind() && (a.kind()==SourceKind.SHARED?a.blob().equals(b.blob()):
            a.sourceKey().equals(b.sourceKey()) && a.mr()==b.mr() && a.path().equals(b.path()));
    }

    private static void add(Map<Object,Suggestion> choices,Reference ref,String group,String reason) {
        Object item;
        String label;
        if(ref.kind()==SourceKind.SHARED) {
            item=new Page(UUID.fromString(ref.blob()),ref.sourceNumber());
            label=ref.path()+" · V"+ref.sourceNumber();
        } else {
            item=new Merge(ref.repositoryId(),ref.mr(),ref.sha());
            label=ref.repository()+" !"+ref.mr()+" · "+ref.sha().substring(0,8);
        }
        choices.putIfAbsent(item,new Suggestion(item,label,group,reason));
    }
}
