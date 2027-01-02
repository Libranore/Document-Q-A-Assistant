package local.workspace.delivery;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.time.*;
import local.workspace.ModelTrace;
import static local.workspace.delivery.ProjectEvidence.slice;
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
    record Question(String question,String asOf,ProjectEvidence.Scope scope,String conversationId,String depth,JsonNode confirmed,String detail) {}
    record Citation(String path,String sha,String href,String quote,String label,@JsonInclude(JsonInclude.Include.NON_NULL) String repository,
                    @JsonInclude(JsonInclude.Include.NON_NULL) Version version) {
        record Version(Instant at,int mr,String branch,Decision decision) {}
        Citation(String path,String sha,String href) {this(path,sha,href,"","原文及批准记录",null,null);}
        Citation located(Document doc,Long repositoryId,Decision decision) {
            String text=doc.text().strip();
            String kind=doc.ref().note()!=null?switch(doc.reviews().get(0).action()) {
                case "adoption" -> "采纳理由";
                case "suggestion" -> "待审修改建议";
                case "discussion" -> "讨论意见";
                default -> "开发通知";
            }:ProjectEvidence.local(doc.ref())?"版本原文":
                ProjectEvidence.ticket(doc.ref())?"票据原文":"原文及批准记录";
            var ref=doc.ref();
            var version=ref.kind()==SourceKind.MERGE_REQUEST && ref.note()==null?
                new Version(ref.at(),ref.mr(),doc.context().branch(),decision):null;
            return new Citation(path,sha,href,text.substring(0,Math.min(160,text.length())),kind,repositoryId==null?null:ref.repository(),version);
        }
    }
    record Chat(String id,String question,String answer,List<Citation> citations,String scope,InquiryRuns.Progress run,List<DeliveryTasks.Citation> deliverySources,String previousId,
                List<Candidate> candidates,Long repositoryId,@JsonInclude(JsonInclude.Include.NON_EMPTY) List<ProjectEvidence.Page> pages,
                @JsonInclude(JsonInclude.Include.NON_NULL) ProjectEvidence.Scope selection,@JsonInclude(JsonInclude.Include.NON_NULL) String depth,
                @JsonInclude(JsonInclude.Include.NON_EMPTY) List<DeliveryTasks.ReleaseReport> reports,String detail) {}
    record Candidate(long repositoryId,String repository) {}
    private final AnswerDetails details;
    private final PrivateProjects projects;
    private final DeliveryDatabase data;
    private final ApprovalHistory history;
    private final ProjectEvidence evidence;
    private final CandidateSearch search;
    private final RepositorySync sync;
    private final InquiryRuns runs;
    private final DeepInvestigation deep;
    private static final DecisionInquiry.Plan DEFAULT_PLAN=new DecisionInquiry.Plan("","","decision");
    private final DeliveryTasks tasks;
    private final DeliveryRuns deliveryRuns;
    private final ModelTrace traces;
    private final OrganizationMapper organizations;
    ProjectQuestions(AnswerDetails details,PrivateProjects projects,DeliveryDatabase data,ApprovalHistory history,RepositorySync sync,InquiryRuns runs,ProjectEvidence evidence,CandidateSearch search,DeliveryTasks tasks,DeliveryRuns deliveryRuns,ModelTrace traces,
                     DeepInvestigation deep,OrganizationMapper organizations) {
        this.details=details;
        this.deep=deep;
        this.organizations=organizations;
        this.traces=traces;
        this.deliveryRuns=deliveryRuns;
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
        return cutoff(value);
    }
    static Instant cutoff(String value) {
        if(value==null || value.isBlank()) return Instant.now();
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
    private static boolean dated(Question input) {
        return (input.asOf!=null && !input.asOf.isBlank()) || input.question.matches("(?s).*\\d{4}[-年]\\d{1,2}[-月]\\d{1,2}.*");
    }
    private static DecisionInquiry.FollowUp followUp(Question input,Saved prior) {
        String query=input.question.strip();
        boolean reason=query.matches("(?s).*(为什么|为何|采纳理由|什么原因).*");
        boolean historical=dated(input);
        String previous="";
        if(prior!=null) {
            previous=prior.result.plan().scope();
            var context=prior.result.followUp();
            historical|=context!=null && context.historical();
            boolean elliptical=query.matches("(?:那|那么)?(?:为什么|为何|什么原因|采纳理由|定了几次|重试几次|几次|为什么选这个次数|为什么这样定)[呢啊吗？?。 ]*");
            boolean correction=query.matches("(?:我问的是|我说的是|我指的是|改查|换成|那)?(?:正式环境|生产环境|沙箱|测试环境|线上环境|production|sandbox)[呢啊吗？?。 ]*");
            if(elliptical || correction) {
                String old=prior.result.query(prior.question);
                if(correction) {
                    String env=EvidenceSearch.environment(query);
                    query=env+old.replaceAll("(?i)正式环境|生产环境|沙箱|测试环境|线上环境|production|sandbox|\\bprod\\b","");
                } else query=old;
            }
        }
        return new DecisionInquiry.FollowUp(input.conversationId,query,previous,reason,historical);
    }
    private static final Pattern VERSION=Pattern.compile("(?i)(?:\\bv|版本\\s*|第\\s*(?=\\d+版))(\\d+)(?!\\d)");
    private static final Pattern NUMBER=Pattern.compile("(?i)(?:MR|需求|票据|合并请求)?\\s*([#!])([1-9][0-9]{0,8})(?![0-9])");
    private static final Pattern FILE=Pattern.compile("(?i)[\\p{L}0-9_./-]+\\.(?:markdown|md)(?![A-Za-z0-9_])");
    private static final Pattern REPOSITORY=Pattern.compile("[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+");
    private static final Pattern TERM=Pattern.compile("(?i)CI/CD|I/O|TCP/IP|HTTP/HTTPS|SSL/TLS|A/B|B/S|C/S|AC/DC|UI/UX");
    private static final Pattern SOURCE_BEFORE=Pattern.compile("(?:改查|换成|我问的是|我指的是|切换到|仓库)\\s*[:：]?\\s*$");
    private static final Pattern SOURCE_AFTER=Pattern.compile("^\\s*(?:[!#]\\d+|仓库)");

    // Match selectors at this occurrence only. A technical term can coexist with a real project path.
    private static boolean ordinaryTerm(String text,java.util.regex.Matcher match) {
        String term=match.group().replaceFirst("[.]+$","");
        return TERM.matcher(term).matches()
            && !SOURCE_BEFORE.matcher(text).region(0,match.start()).find()
            && !SOURCE_AFTER.matcher(text).region(match.start()+term.length(),text.length()).find();
    }
    private static String namedRepository(String question) {
        var text=QuickLookup.withoutPaths(question);
        var match=REPOSITORY.matcher(text);
        while(match.find()) if(!ordinaryTerm(text,match)) return match.group();
        return null;
    }
    @GetMapping("/materials")
    List<ProjectEvidence.Merge> materials(@PathVariable String id,HttpServletRequest request) {
        return evidence.materials(id,Accounts.current(request));
    }

    private static void checkSelection(ProjectEvidence.Scope last,ProjectEvidence.Scope base) {
        if(last!=null && last.mode()==null && (last.repositoryId()!=null || last.mr()!=null ||
                last.issue()!=null || last.path()!=null || !last.pages().isEmpty() ||
                last.branch()!=null && !last.branch().isBlank() || last.business()!=null && !last.business().isBlank()))
            throw new ResponseStatusException(BAD_REQUEST,"原会话有限制，请另开会话选择资料");
        if(last!=null && last.mode()!=null && base.strict() && !base.equals(last) &&
                (!last.pages().equals(base.pages()) || !last.merges().equals(base.merges())))
            throw new ResponseStatusException(BAD_REQUEST,"严格追问需保留原选材，变更请另开会话");
    }

    void checkHandoff(String id,String account,String key,ProjectEvidence.Scope scope) {
        if(key==null) return;
        var last=recommendationContext(id,key,account);
        checkSelection(last.scope(),scope);
        if(last.cutoff()!=null || !Set.of("complete","stopped").contains(runs.progress(key).status())
                || readableTurns(id,account).stream().noneMatch(row->row.id().equals(key)))
            throw new ResponseStatusException(CONFLICT);
    }

    record Resolution(ProjectEvidence.Scope scope,DecisionInquiry.FollowUp follow,List<Candidate> choices,boolean partial) {}
    private Resolution resolve(String id,String account,Question input,Saved prior,Instant at,DecisionInquiry.FollowUp follow) {
        var last=prior==null?null:prior.result.scope();
        var base=input.scope!=null?input.scope:last!=null?last:ProjectEvidence.Scope.ALL;
        if(last!=null && last.mode()!=null && base.mode()==null)
            throw new ResponseStatusException(BAD_REQUEST,"请明确选择优先模式后再补查");
        if(base.mode()!=null) {
            checkSelection(last,base);
            if(base.strict() && namedRepository(input.question)!=null)
                throw new ResponseStatusException(BAD_REQUEST,"请用选材面板指定仓库和版本");
            if(base.strict()) {
                var version=VERSION.matcher(QuickLookup.withoutPaths(input.question));
                while(version.find()) {
                    String number=version.group(1);
                    if(base.pages().stream().noneMatch(p->String.valueOf(p.version()).equals(number)))
                        throw new ResponseStatusException(BAD_REQUEST,"所问版本不在已选资料中");
                }
                var named=NUMBER.matcher(input.question);
                while(named.find()) {
                    String number=named.group(2);
                    if(!named.group(1).equals("!") || base.merges().stream().noneMatch(m->String.valueOf(m.mr()).equals(number)))
                        throw new ResponseStatusException(BAD_REQUEST,"所问对象不在已选资料中");
                }
            }
            evidence.questionSources(id,account,at,base);
            return new Resolution(base,follow,List.of(),false);
        }
        String branch=base.branch(), business=base.business();
        if(last!=null) {
            if(branch==null || branch.isBlank()) branch=last.branch();
            if(business==null || business.isBlank()) business=last.business();
        }
        var pages=base.pages().isEmpty() && last!=null?last.pages():base.pages();
        if(!pages.isEmpty()) {
            var version=VERSION.matcher(QuickLookup.withoutPaths(input.question));
            while(version.find()) {
                String requested=version.group(1);
                if(pages.stream().noneMatch(page->String.valueOf(page.version()).equals(requested)))
                    throw new ResponseStatusException(BAD_REQUEST);
            }
            // Never match a displayed version by filename or fall back to a different project.
            if(base.repositoryId()!=null && base.repositoryId()!=0 || base.mr()!=null || base.issue()!=null
                    || base.path()!=null || branch!=null && !branch.isBlank()
                    || NUMBER.matcher(input.question).find() || namedRepository(input.question)!=null)
                throw new ResponseStatusException(BAD_REQUEST);
            var scope=new ProjectEvidence.Scope("",null,null,business,0L,null,pages);
            evidence.questionSources(id,account,at,scope);
            return new Resolution(scope,follow,List.of(),false);
        }
        Long selected=base.repositoryId()!=null?base.repositoryId():last==null?null:last.repositoryId();
        Integer mr=base.mr(),issue=base.issue();
        String path=base.path(),query=follow.query();
        if(last!=null && mr==null && issue==null && path==null) {
            mr=last.mr();issue=last.issue();path=last.path();
        }
        var number=NUMBER.matcher(input.question);
        boolean paired="deep".equals(input.depth) || "quick".equals(input.depth) ||
            input.question.matches("(?s).*(交付|测试|验收).*") &&
            (issue!=null || input.question.contains("#")) && (mr!=null || input.question.contains("!"));
        if(paired) {
            while(number.find()) {
                int iid=Integer.parseInt(number.group(2));
                if(number.group(1).equals("!")) {
                    if(mr!=null && !mr.equals(iid)) throw new ResponseStatusException(BAD_REQUEST,"请明确单个 MR");
                    mr=iid;
                } else {
                    if(issue!=null && !issue.equals(iid)) throw new ResponseStatusException(BAD_REQUEST,"请明确单个票据");
                    issue=iid;
                }
            }
            query=NUMBER.matcher(query).replaceAll("").strip();
        } else if(number.find()) {
            path=null;
            mr=number.group(1).equals("!")?Integer.valueOf(number.group(2)):null;
            issue=mr==null?Integer.valueOf(number.group(2)):null;
            query=NUMBER.matcher(query).replaceFirst("").strip();
        }
        var file=FILE.matcher(QuickLookup.withoutPaths(input.question));
        if(file.find()) {
            path=file.group();
            query=query.replace(path,"").strip();
        }
        String name=namedRepository(query);
        var scope=new ProjectEvidence.Scope(branch,mr,issue,business,selected,path);
        var choices=new ArrayList<Candidate>();
        boolean partial=false;
        if(paired && mr!=null && issue!=null && (selected==null || name!=null)) {
            var readable=readableRepositories(id,account);
            if(name!=null) {
                Long found=readable.entrySet().stream().filter(e->name.equals(e.getValue())).map(Map.Entry::getKey)
                    .findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
                if(selected!=null && !selected.equals(found)) throw new ResponseStatusException(BAD_REQUEST);
                scope=scope.in(found);
            } else if(readable.size()==1) scope=scope.in(readable.keySet().iterator().next());
            else readable.forEach((repo,label)->choices.add(new Candidate(repo,label)));
        } else if(!Objects.equals(selected,0L) && (name!=null || selected==null && (mr!=null || issue!=null || path!=null))) {
            var sources=evidence.sources(id,account,at,null,ProjectEvidence.Selection.ALL);
            if(name!=null) {
                Long source=sources.repositories().get(name);
                if(source!=null) {
                    scope=scope.in(source);
                    query=query.replace(name,"").strip();
                } else if(query.matches("(?s)^(改查|换成|我问的是|我指的是|仓库)\\s*.*") ||
                        input.question.contains(name+"!") || input.question.contains(name+"#"))
                    throw new ResponseStatusException(NOT_FOUND);
            }
            if(scope.repositoryId()==null && (mr!=null || issue!=null || path!=null)) {
                partial=sources.partial();
                var matches=new LinkedHashMap<String,String>();
                var scoped=evidence.scoped(id,sources,scope);
                var plan=new DecisionInquiry.Plan("",EvidenceSearch.environment(query),
                    query.matches("(?s).*(最新代码|新增代码|最新提交).*")?"code":follow.reason()?"reason":"decision");
                for(var repo:sources.repositories().entrySet()) {
                    var docs=scoped.stream().filter(d->d.ref().repository().equals(repo.getKey())).toList();
                    if(docs.isEmpty()) continue;
                    var hits=search.rank(query,plan,docs,new CandidateSearch.Scope(id,account,at.toString(),true,scope.in(repo.getValue())),false,
                        ()->{}).hits(); // Recheck the whole set after ranking all repositories.
                    if(!hits.isEmpty()) matches.put(repo.getKey(),history.answer(query,plan,hits,at).text());
                }
                evidence.recheckRanked(id,account,sources);
                if(matches.values().stream().distinct().count()>1)
                    matches.keySet().forEach(repo->choices.add(new Candidate(sources.repositories().get(repo),repo)));
                else if(!matches.isEmpty()) scope=scope.in(sources.repositories().get(matches.keySet().iterator().next()));
            }
        }
        if(prior!=null && query.matches("(改查|换成|我问的是|我指的是|那)?[呢？?。 ]*")) query=prior.result.query(prior.question);
        if(query.isBlank()) query="写了什么？";
        return new Resolution(scope,new DecisionInquiry.FollowUp(follow.previousId(),query,follow.previousEnvironment(),
            follow.reason(),follow.historical(),follow.askedAt(),follow.arrivalOrder()),choices,partial);
    }
    private static boolean releaseStatus(String question) {
        return question.matches("(?s).*(?:上线了[吗么]|实际部署了吗|部署了吗|部署状态|上线状态|"+
            "是否(?:已(?:经)?)?(?:上线|部署)(?!前|后|时|需要|流程|条件)|"+
            "(?:已经|已)?(?:发布|部署)到(?:生产|线上)(?:环境)?了?[吗么]).*");
    }

    // A pre-selection server must reject this URL before it can dispatch an unrestricted question.
    @PostMapping(value="/questions/selected",consumes="application/json")
    Chat selected(@PathVariable String id,@RequestBody Question input,@RequestParam(defaultValue="false") boolean background,
                  HttpServletRequest request,HttpServletResponse response) {
        if(input.scope==null || input.scope.mode()==null) throw new ResponseStatusException(BAD_REQUEST);
        return ask(id,input,background,request,response);
    }

    @PostMapping(value="/questions",consumes="application/json")
    Chat ask(@PathVariable String id,@RequestBody Question input,@RequestParam(defaultValue="false") boolean background,
             HttpServletRequest request,HttpServletResponse response) {
        return ask(id,input,background,false,request,response);
    }

    // Preparing a deep question records a decision point, never a runnable job.
    @PostMapping(value="/questions/prepare",consumes="application/json")
    Chat prepare(@PathVariable String id,@RequestBody Question input,HttpServletRequest request,HttpServletResponse response) {
        return ask(id,input,true,true,request,response);
    }

    private Chat ask(String id,Question input,boolean background,boolean prepare,
                     HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(id,account);
        if(input.question==null || input.question.isBlank() || input.question.length()>500) throw new ResponseStatusException(BAD_REQUEST);
        String detail=details.resolve(account,input.detail);
        String depth=Objects.requireNonNullElse(input.depth,"auto");
        if(!Set.of("auto","quick","deep").contains(depth)) throw new ResponseStatusException(BAD_REQUEST);
        if(depth.equals("auto") && input.question.matches("(?s).*(交付|测试|验收).*") &&
                (input.scope!=null && input.scope.issue()!=null || input.question.matches("(?s).*#[0-9].*")) &&
                (input.scope!=null && input.scope.mr()!=null || input.question.matches("(?s).*![0-9].*"))) depth="deep";
        if(prepare && !depth.equals("deep")) throw new ResponseStatusException(BAD_REQUEST);
        if(!prepare && depth.equals("deep") && (input.confirmed==null || !input.confirmed.booleanValue()))
            throw new ResponseStatusException(PRECONDITION_REQUIRED,"请先确认深度调查范围");
        var prior=input.conversationId==null?null:saved(id,input.conversationId,account);
        if(prior!=null && prior.result.scope()!=null && prior.result.scope().mode()!=null &&
                (input.scope==null || !input.scope.strict()))
            evidence.questionSources(id,account,prior.cutoff,prior.result.scope());
        var context=followUp(input,prior);
        Instant at=context.historical() && prior!=null && !dated(input)?prior.cutoff:cutoff(input);
        var resolution=resolve(id,account,input,prior,at,context);
        var scope=resolution.scope;
        var follow=resolution.follow;
        if(!resolution.choices.isEmpty()) return new Chat(null,input.question,"请先选择仓库",List.of(),scope.label(),
            null,List.of(),input.conversationId,resolution.choices,null,null,null,depth,List.of(),detail);
        if(!prepare && !depth.equals("quick") && !scope.strict() && (scope.mode()==null || !scope.merges().isEmpty()) &&
            !Objects.equals(scope.repositoryId(),0L) && !follow.historical() && releaseStatus(input.question) &&
            !input.question.matches("(?s).*\\d{4}[-年].*")) {
            var release=deliveryRuns.execute("release-question",response,()->{
                var refs=tasks.lookup(id,account,scope);
                if(refs.isEmpty()) return null;
                String key=UUID.randomUUID().toString();
                data.tx.executeWithoutResult(tx->{
                    runs.guardParent(id,account,follow.previousId());
                    data.db.update("insert into delivery_chat values(?,?,?,?,?,?)",key,id,account,input.question,Instant.now().toString(),
                        sync.encode(Map.of("deliveryTasks",refs,"scope",scope,"runId",DeliveryRuns.id(),"partial",resolution.partial,"followUp",follow)));
                    details.remember(key,detail);
                });
                var trace=traces.begin("release",key,key).owner(account);
                trace.stage("delivery-lookup");
                var chat=conversation(id,key,request,response);
                trace.finish("complete",resolution.partial || chat.deliverySources().isEmpty(),
                    chat.deliverySources().stream().map(DeliveryTasks.Citation::digest).toList());
                return chat;
            });
            if(release!=null) return release;
        }
        String key=runs.create(id,account,input.question,at,scope,follow,background,resolution.partial,depth,detail,prepare);
        if(background) return new Chat(key,input.question,"",List.of(),scope.label(),runs.progress(key),List.of(),follow.previousId(),List.of(),scope.repositoryId(),scope.pages(),scope.mode()==null?null:scope,depth,List.of(),detail);
        runs.advance(id,key,account);
        return conversation(id,key,request,response);
    }
    @DeleteMapping("/conversations/{key}")
    List<String> remove(@PathVariable String id,@PathVariable String key,HttpServletRequest request) {
        return runs.remove(id,Accounts.current(request),key);
    }

    record Control(String id, InquiryRuns.Progress run) {}

    @PostMapping("/conversations/{key}/stop")
    Control stop(@PathVariable String id,@PathVariable String key,HttpServletRequest request) {
        runs.stop(id,Accounts.current(request),key);
        return new Control(key,runs.progress(key));
    }

    @PostMapping("/conversations/{key}/retry")
    Control retry(@PathVariable String id,@PathVariable String key,@RequestBody(required=false) JsonNode input,HttpServletRequest request) {
        String account=Accounts.current(request);
        var original=saved(id,key,account);
        if (!"stopped".equals(runs.progress(key).status())) throw new ResponseStatusException(CONFLICT);
        if("deep".equals(original.result.depth()) && (input==null || !input.path("confirmed").booleanValue()))
            throw new ResponseStatusException(PRECONDITION_REQUIRED);
        var scope=original.result.scope();
        var sources=evidence.questionSources(id,account,original.cutoff,scope);
        Long repo=scope==null?null:scope.repositoryId();
        if (repo!=null && repo!=0 && !sources.repositories().containsValue(repo))
            throw new ResponseStatusException(CONFLICT,"原仓库已不可读");
        if (mentionsRepository(original.question)
                && !visibleNames(original.question,readableRepositories(id,account)))
            throw new ResponseStatusException(CONFLICT,"原问题范围已变化");
        for (var ref:original.result.answer().citations())
            if (lookup(id,account,original.cutoff,sources,ref).isEmpty())
                throw new ResponseStatusException(CONFLICT,"原依据已不可读，请重新核对范围");
        String next=runs.retry(id,account,key);
        return new Control(next,runs.progress(next));
    }
    @PostMapping("/conversations/{key}/resume")
    Chat resume(@PathVariable String id,@PathVariable String key,@RequestBody(required=false) JsonNode input,
                HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        var original=saved(id,key,account);
        String state=runs.progress(key).status();
        if("invalid".equals(state)) throw new ResponseStatusException(CONFLICT,InquiryRuns.INVALID);
        if("deep".equals(original.result.depth()) && Set.of("confirmation","paused").contains(state)) {
            if(input==null || !input.path("confirmed").booleanValue()) throw new ResponseStatusException(PRECONDITION_REQUIRED);
            runs.confirm(id,account,key,state,"quick".equals(input.path("depth").asText()),input.path("checkpoint").asText());
        } else if("paused".equals(state)) runs.advance(id,key,account);
        return conversation(id,key,request,response);
    }
    // The old endpoint lists only unfinished runs. A history title must not expose
    // a repository the current viewer can no longer read, even before opening the chat.
    @GetMapping(value="/conversations",params="history=true")
    List<HistoryEntry> history(@PathVariable String id,HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(id,account);
        String[] offsets=request.getParameterValues("offset");
        if(offsets!=null && (offsets.length!=1 || !offsets[0].matches("[1-9][0-9]{0,8}")))
            throw new ResponseStatusException(BAD_REQUEST);
        int offset=offsets==null?0:Integer.parseInt(offsets[0]);
        if (!Boolean.TRUE.equals(data.db.queryForObject(
            "select exists(select 1 from delivery_chat where project=? and account=?)",Boolean.class,id,account)))
            return List.of();
        var readable=readableRepositories(id,account);
        // A renamed thread can include restricted turns on another page. Authorize the full chain first.
        var rows=authorizedHistory(id,account,readable,taskSources(id,account));
        int end=Math.min(offset+20,rows.size());
        if(end<rows.size()) response.setHeader("X-History-Next",Integer.toString(end));
        return rows.subList(Math.min(offset,end),end).stream()
            .map(item -> item.organization().revision()==0 ? new HistoryEntry(item.id(),item.question(),null) : item)
            .toList();
    }

    record HistoryEntry(String id,String question,
        @JsonInclude(JsonInclude.Include.NON_NULL) ConversationOrganization organization) {}

    @PostMapping(value="/conversations/{key}/organization",consumes="application/json")
    @ResponseStatus(NO_CONTENT)
    void organize(@PathVariable String id,@PathVariable String key,@RequestBody ConversationOrganization.Change change,
                  HttpServletRequest request) {
        String account=Accounts.current(request);
        projects.require(id,account);
        var readable=readableRepositories(id,account);
        var sources=taskSources(id,account);
        data.tx.executeWithoutResult(tx -> {
            // Match repository detachment's lock order. Do not hold either lock during remote reads.
            data.db.queryForObject("select gitlab_revision from delivery_account where account=? for update",Long.class,account);
            GitLabReadGuard.requireCurrent(request,sync.personal,account);
            runs.guardParent(id,account,key);
            readable.keySet().retainAll(sync.repositories(id));
            var current=authorizedHistory(id,account,readable,sources).stream()
                .filter(row -> row.id().equals(key) && row.organization().root()!=null)
                .findFirst().orElseThrow(() -> new ResponseStatusException(NOT_FOUND)).organization();
            var next=current.apply(change);
            if(next==current) return;
            if(next.title()!=null && !visibleNames(next.title(),readable)) throw new ResponseStatusException(BAD_REQUEST);
            if(current.revision()==0) organizations.create(next);
            else if(organizations.update(next)!=1) throw new ResponseStatusException(CONFLICT);
        });
    }

    List<HistoryEntry> searchableHistory(String id,String account,Map<Long,String> readable) {
        return authorizedHistory(id,account,readable,taskSources(id,account)).stream()
            .filter(entry -> entry.organization().root()!=null)
            .toList();
    }

    private record Title(String key,String question,JsonNode payload,String cutoff,ConversationOrganization organization) {
        long arrivalOrder() { return payload.path("followUp").path("arrivalOrder").asLong(0); }
        Instant askedAt() { return Instant.parse(payload.path("followUp").path("askedAt").asText(cutoff)); }
        String parent() { return payload.path("followUp").path("previousId").asText(null); }
    }

    // Deployment questions can reference a task without naming a repository in the scope.
    // Verify its issue and every merge once per request, before taking any write locks.
    private Map<String,Set<Long>> taskSources(String id,String account) {
        var keys=new HashSet<String>();
        data.db.query("""
            select payload from delivery_chat where project=? and account=? and payload like '%"deliveryTasks"%'
            """,row -> {
                var payload=sync.decode(row.getString(1),new TypeReference<JsonNode>(){});
                for(var ref:payload.path("deliveryTasks")) keys.add(ref.path("task").asText());
            },id,account);
        var sources=new HashMap<String,Set<Long>>();
        for(String key:keys) {
            try {
                var scope=tasks.readScope(id,key,account);
                if(scope.target()==null || scope.repair() || scope.issueRepositoryId()==null) continue;
                var repositories=new HashSet<Long>();
                repositories.add(scope.issueRepositoryId());
                for(var merge:scope.mergeRequests()) repositories.add(merge.repositoryId());
                sources.put(key,repositories);
            } catch(ResponseStatusException denied) { /* The dependent history stays hidden. */ }
        }
        projects.require(id,account);
        return sources;
    }

    List<HistoryEntry> readableTurns(String id,String account) {
        return searchableHistory(id,account,readableRepositories(id,account));
    }

    private List<HistoryEntry> authorizedHistory(String id,String account,Map<Long,String> readable,
                                                 Map<String,Set<Long>> sources) {
        var rows=data.db.query("""
            select c.id,c.question,c.payload,c.cutoff,o.title,o.favorite,o.revision
            from delivery_chat c left join conversation_organization o on o.root=c.id
            where c.project=? and c.account=? order by c.id
            """,(r,i)->new Title(r.getString(1),r.getString(2),
                sync.decode(r.getString(3),new TypeReference<JsonNode>(){}),r.getString(4),
                new ConversationOrganization(r.getString(1),r.getString(5),r.getBoolean(6),r.getInt(7))),id,account);
        // A custom name may describe any turn. Reveal it only if the entire chain is readable.
        var index=new HashMap<String,Title>();
        rows.forEach(row -> index.put(row.key(),row));
        var roots=new HashMap<String,Title>();
        var blocked=new HashSet<String>();
        var titles=new HashMap<String,String>();
        for(var row:rows) {
            var path=new LinkedHashSet<String>();
            Title root=row;
            while(root!=null && root.parent()!=null) {
                if(roots.containsKey(root.key())) { root=roots.get(root.key()); break; }
                if(!path.add(root.key())) { root=null; break; }
                root=index.get(root.parent());
            }
            path.add(row.key());
            for(String key:path) roots.put(key,root);
            String text=title(id,row.question(),row.payload(),readable);
            for(var ref:row.payload().path("deliveryTasks")) {
                var required=sources.get(ref.path("task").asText());
                if(required==null || !readable.keySet().containsAll(required)) text="所选资料不可读";
            }
            titles.put(row.key(),text);
            if(root!=null && ("所选资料不可读".equals(text) || row.organization().title()!=null &&
                !visibleNames(row.organization().title(),readable))) blocked.add(root.key());
        }
        var hidden=new ConversationOrganization(null,null,false,0);
        return rows.stream().sorted(Comparator.comparing(Title::askedAt).thenComparingLong(Title::arrivalOrder).reversed()).map(row -> {
            Title root=roots.get(row.key());
            return new HistoryEntry(row.key(),titles.get(row.key()),
                root==null || blocked.contains(root.key()) ? hidden : root.organization());
        }).toList();
    }

    Map<Long,String> readableRepositories(String id,String account) {
        var readable=new HashMap<Long,String>();
        for(long number:sync.associated(id,account)) {
            try {
                var access=sync.verified(id,account,number);
                if(access!=null && access.healthy()) readable.put(number,access.repository());
            } catch(ResponseStatusException e) {
                if(!e.getStatusCode().is5xxServerError()) throw e;
            }
        }
        projects.require(id,account);
        readable.keySet().retainAll(sync.repositories(id));
        return readable;
    }

    private String title(String id,String question,JsonNode payload,Map<Long,String> readable) {
        return visibleHistory(id,question,payload,readable)?question:"所选资料不可读";
    }

    boolean visibleHistory(String id,String question,JsonNode payload,Map<Long,String> readable) {
        if(!published(id,payload)) return false;
        for(var selected:payload.path("scope").path("merges"))
            if(!readable.containsKey(selected.path("repositoryId").asLong())) return false;
        long repo=payload.path("scope").path("repositoryId").asLong(0);
        boolean visible=repo==0 || readable.containsKey(repo);
        var refs=payload.has("answer")?payload.path("answer").path("citations"):payload.path("citations");
        for(var ref:refs) {
            String name=ref.path("repository").asText();
            if(name.equals("shared") || name.equals("personal")) continue;
            if(ref.hasNonNull("repositoryId")) visible &= name.equals(readable.get(ref.path("repositoryId").asLong()));
            else visible &= readable.containsValue(name);
        }
        visible &= visibleNames(question,readable);
        return visible;
    }

    // Check GitLab's project path before stripping API paths and URL hosts.
    private static final Pattern GITLAB_LINK=Pattern.compile("(?i)(https?://[^/\\s?#]+)/([a-z0-9_.%/-]+)");
    private static boolean mentionsRepository(String question) {
        return GITLAB_LINK.matcher(question).find() || namedRepository(question)!=null;
    }
    private boolean visibleNames(String question,Map<Long,String> readable) {
        var links=GITLAB_LINK.matcher(question);
        while(links.find()) {
            try {
                String origin=links.group(1);
                String path=org.springframework.web.util.UriUtils.decode(links.group(2),java.nio.charset.StandardCharsets.UTF_8);
                int marker=path.indexOf("/-/");
                if(marker>=0) path=path.substring(0,marker);
                else {
                    // Leave ordinary API and documentation URLs alone.
                    if(!origin.equalsIgnoreCase(sync.git.host) && !origin.matches("(?i)https?://gitlab[.:-].*")) continue;
                    path=path.replaceFirst("/+$","").replaceFirst("\\.git$","");
                    if(!path.contains("/")) continue;
                }
                if(!readable.containsValue(path)) return false;
            } catch(IllegalArgumentException invalid) {
                return false;
            }
        }
        var text=FILE.matcher(QuickLookup.withoutPaths(question)).replaceAll(" ");
        var names=REPOSITORY.matcher(text);
        while(names.find()) if(!ordinaryTerm(text,names) && !readable.containsValue(names.group())) return false;
        return true;
    }

    private boolean published(String project,String document,int version) {
        return Boolean.TRUE.equals(data.db.queryForObject("""
            select exists(select 1 from delivery_document d join delivery_document_version v on v.document=d.id
                where d.project=? and d.id=? and v.number=? and not v.withdrawn)
            """,Boolean.class,project,document,version));
    }

    private boolean published(String project,JsonNode payload) {
        for(var page:payload.path("scope").path("pages"))
            if(!published(project,page.path("document").asText(),page.path("version").asInt())) return false;
        var refs=payload.has("answer")?payload.path("answer").path("citations"):payload.path("citations");
        for(var ref:refs) if("shared".equals(ref.path("repository").asText()) &&
                !published(project,ref.path("blob").asText(),ref.path("sourceNumber").asInt())) return false;
        return true;
    }

    private String detailTitle(String id,String account,String question,JsonNode payload) {
        // A question can mention more repositories than its selected scope covers.
        if(!mentionsRepository(question) && !payload.has("deliveryTasks"))
            return published(id,payload)?question:"所选资料不可读";
        return title(id,question,payload,readableRepositories(id,account));
    }

    @GetMapping("/conversations")
    List<InquiryRuns.Entry> unfinished(@PathVariable String id,HttpServletRequest request) {
        String account=Accounts.current(request);
        projects.require(id,account);
        var entries=runs.unfinished(id,account);
        if(entries.isEmpty()) return List.of();
        var readable=readableRepositories(id,account);
        return entries.stream().map(entry->{
            var tree=sync.decode(entry.payload(),new TypeReference<JsonNode>(){});
            return new InquiryRuns.Entry(entry.id(),title(id,entry.question(),tree,readable));
        }).toList();
    }
    private record Saved(String question,Instant cutoff,DecisionInquiry.Investigation result) {}
    private DecisionInquiry.Investigation decode(String payload) {
        var tree=sync.decode(payload,new TypeReference<JsonNode>(){});
        if(tree.has("deliveryTasks")) {
            // Inherit identifiers and filters only. Never reuse an old deployment verdict.
            if(!tree.hasNonNull("scope")) throw new ResponseStatusException(CONFLICT,"旧交付记录缺少范围，请新建问答");
            var scope=sync.decode(tree.get("scope").toString(),new TypeReference<ProjectEvidence.Scope>(){});
            var follow=tree.hasNonNull("followUp")?sync.decode(tree.get("followUp").toString(),
                new TypeReference<DecisionInquiry.FollowUp>(){}):null;
            return new DecisionInquiry.Investigation(DEFAULT_PLAN,new Answer("",List.of()),scope,follow);
        }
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
    record RecommendationContext(ProjectEvidence.Scope scope,Instant cutoff,String question) {}
    RecommendationContext recommendationContext(String id,String key,String account) {
        var previous=saved(id,key,account);
        var result=previous.result;
        var historical=result.followUp()!=null && result.followUp().historical();
        return new RecommendationContext(Objects.requireNonNullElse(result.scope(),ProjectEvidence.Scope.ALL),
            historical?previous.cutoff:null,result.query(previous.question));
    }
    private record View(Saved saved,InquiryRuns.Progress run) {}
    @GetMapping("/conversations/{key}") Chat conversation(@PathVariable String id,@PathVariable String key,HttpServletRequest request,HttpServletResponse response) {
        String account=Accounts.current(request);
        projects.require(id,account);
        var payload=data.db.query("select question,payload from delivery_chat where project=? and account=? and id=?",
            (r,i)->List.of(r.getString(1),r.getString(2)),id,account,key).stream().findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
        var tree=sync.decode(payload.get(1),new TypeReference<JsonNode>(){});
        if(tree.has("deliveryTasks")) {
            var selected=tree.path("scope").hasNonNull("mode")?
                sync.decode(tree.get("scope").toString(),new TypeReference<ProjectEvidence.Scope>(){}):null;
            if(selected!=null) evidence.questionSources(id,account,Instant.now(),selected);
            var refs=sync.decode(tree.get("deliveryTasks").toString(),new TypeReference<List<DeliveryTasks.AnswerRef>>(){});
            var answer=DeliveryRuns.id()==null?
                deliveryRuns.execute("release-history",response,()->tasks.answer(id,account,refs)):tasks.answer(id,account,refs);
            String label="交付任务"+(tree.hasNonNull("runId")?" · 查证运行标识 "+tree.get("runId").asText():"");
            if(selected!=null) {
                evidence.questionSources(id,account,Instant.now(),selected);
                label=selected.label()+" · 补查来源为匹配提交的交付记录 · "+label;
            }
            String question=detailTitle(id,account,payload.get(0),tree);
            String text=tree.path("partial").asBoolean()?"本次未覆盖全部资料，仅依据可核实的来源回答。\n"+answer.text():answer.text();
            return new Chat(key,question,text,List.of(),label,runs.progress(key),answer.sources(),
                tree.path("followUp").path("previousId").asText(null),List.of(),null,selected==null?null:selected.pages(),selected,null,answer.reports(),details.saved(key));
        }
        var view=data.tx.execute(tx->{
            projects.require(id,account);
            data.db.queryForList("select chat from delivery_inquiry where chat=? and exists(select 1 from delivery_chat where id=chat and project=? and account=?) for update",String.class,key,id,account);
            return new View(saved(id,key,account),runs.progress(key));
        });
        var saved=view.saved;
        var original=saved.result.answer();
        var scope=saved.result.scope()==null?ProjectEvidence.Scope.ALL:saved.result.scope();
        if(Set.of("confirmation","invalid").contains(view.run.status())) {
            var readable=readableRepositories(id,account);
            var question=title(id,saved.question,tree,readable);
            boolean hidden=question.equals("所选资料不可读");
            String range=scope.repositoryId()==null?"":Objects.equals(scope.repositoryId(),0L)?"本地资料 · ":
                readable.get(scope.repositoryId())+" · ";
            return new Chat(key,question,"",List.of(),hidden?"":range+scope.label(),view.run,List.of(),
                saved.result.followUp().previousId(),List.of(),hidden?null:scope.repositoryId(),hidden?null:scope.pages(),
                hidden || scope.mode()==null?null:scope,saved.result.depth(),List.of(),details.saved(key));
        }
        if(DeepInvestigation.delivery(saved.result)) {
            var result=deep.display(id,account,scope,saved.result.findings());
            var question=title(id,saved.question,tree,readableRepositories(id,account));
            boolean hidden=question.equals("所选资料不可读");
            return new Chat(key,question,hidden?"依据不可读":result.text(),List.of(),hidden?"":scope.label()+" · 深度调查",
                view.run,hidden?List.of():result.sources(),saved.result.followUp().previousId(),List.of(),
                hidden?null:scope.repositoryId(),null,null,saved.result.depth(),List.of(),details.saved(key));
        }
        var sources=evidence.questionSources(id,account,saved.cutoff,scope);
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
        var decisions=new HashMap<Reference,Decision>();
        String text=original.text();
        String notice=original.keywordNotice();
        boolean partial=original.text().isEmpty() && !view.run.status().equals("complete");
        if(partial) text=remaining.isEmpty()?"尚无已核实的可读原文。":"已找到相关原文，待核对问题范围。";
        else if(!original.citations().isEmpty()) {
            var stillVisible=new ProjectEvidence.Sources(readable,sources.online(),sources.roots());
            String query=saved.result.query(saved.question);
            var scoped=evidence.scoped(id,stillVisible,scope);
            var ranked=search.rank(query,saved.result.plan(),scoped,
                new CandidateSearch.Scope(id,account,saved.cutoff.toString(),sources.online(),scope),true,
                ()->evidence.recheckRanked(id,account,sources));
            if(!ranked.notice().isBlank()) notice=ranked.notice();
            var hits=historyHits(ranked.hits(),original.citations(),scoped,scope);
            var checked=history.investigate(query,saved.result.plan(),hits,saved.cutoff,scope,saved.result.depth(),decisions);
            if(remaining.isEmpty()) text="这部分资料目前无权查看或依据已更新。";
            else {
                text=checked.text();
                if(remaining.size()!=original.citations().size()) text+="\n这部分资料目前无权查看。";
                remaining.removeIf(link->{
                    var savedRef=original.citations().get(links.indexOf(link));
                    return checked.citations().stream().noneMatch(ref->pinnedShared(savedRef)?ref.equals(savedRef):ref.sameVersion(savedRef));
                });
            }
        }
        if(sources.partial() || original.partial()) text="本次未覆盖全部资料，仅依据可核实的来源回答。\n"+text;
        boolean multi=readable.stream().filter(d->!ProjectEvidence.local(d.ref())).map(d->d.ref().repository()).distinct().count()>1;
        var located=remaining.stream().map(link->{
            var ref=original.citations().get(links.indexOf(link));
            var doc=readable.stream().filter(d->ref.sameVersion(d.ref())).findFirst().orElseThrow();
            return link.located(slice(doc,ref),multi?sources.repositories().get(doc.ref().repository()):scope.repositoryId(),decisions.get(ref));
        }).toList();
        if(partial) for(var link:located) text+="\n"+link.quote();
        var follow=saved.result.followUp();
        String env=saved.result.plan().scope();
        if(follow!=null && !follow.previousEnvironment().isBlank() && !env.isBlank() && !follow.previousEnvironment().equals(env))
            text="上一条回答适用于"+follow.previousEnvironment()+"。本次按"+env+"重新查证。\n"+text;
        boolean localOnly=Objects.equals(scope.repositoryId(),0L);
        String range=localOnly?"本地资料":scope.repositoryId()==null?sources.visibility():
            sources.repositories().keySet().stream().findFirst().orElse("所选资料不可读");
        if(scope.strict()) {
            range="未补查其他来源";
            if(releaseStatus(saved.question)) text="部署状态未知。所选资料不能证明实际部署。";
        } else if("prefer".equals(scope.mode())) {
            var added=original.citations().stream().filter(ref->!scope.selected(ref))
                .filter(ref->readable.stream().anyMatch(d->ref.sameVersion(d.ref())))
                .map(ref->ref.repository()+" / "+ref.path()+" · "+ref.sha()).distinct().toList();
            if(releaseStatus(saved.question)) text="部署状态未知，当前依据不能证明实际部署。";
            range=added.isEmpty()?"未引用补查资料":"补查来源 "+String.join("、",added);
        }
        if("quick".equals(saved.result.depth())) text+="\n快速查证仅核对核心原文，未核实最新测试和部署。";
        if(!notice.isBlank()) text=notice+"\n"+text;
        boolean unavailable=scope.repositoryId()!=null && !localOnly && !sources.online();
        if(!unavailable && follow!=null && follow.historical())
            range+=" · 查询截至 "+saved.cutoff.atZone(ZoneId.of("Asia/Shanghai")).toLocalDate();
        return new Chat(key,unavailable?"所选资料不可读":detailTitle(id,account,saved.question,tree),text,located,unavailable?range:scope.label()+" · "+range,
            view.run,List.of(),follow==null?null:follow.previousId(),List.of(),unavailable?null:scope.repositoryId(),scope.pages(),scope.mode()==null?null:scope,saved.result.depth(),List.of(),details.saved(key));
    }
    private static boolean pinnedShared(Reference ref) {
        return ref.kind()==SourceKind.SHARED && ref.start()!=null && ref.end()!=null;
    }
    private static List<EvidenceSearch.Hit> historyHits(List<EvidenceSearch.Hit> ranked,List<Reference> citations,
                                                        List<Document> scoped,ProjectEvidence.Scope scope) {
        // A new index can change both the best passage and its boundaries. Keep the version's
        // position among other sources, but use only its authorized, originally cited passages.
        var pinned=new LinkedHashMap<Reference,List<Document>>();
        for(var ref:citations) {
            if(!pinnedShared(ref)) continue;
            var passages=pinned.computeIfAbsent(ref.range(null,null),key->new ArrayList<>());
            if(scope.strict() && !scope.selected(ref)) continue;
            scoped.stream().filter(doc->ref.sameVersion(doc.ref()) && doc.context().accepts(ref.start()))
                .findFirst().ifPresent(doc->passages.add(slice(doc,ref)));
        }
        var hits=new ArrayList<EvidenceSearch.Hit>();
        for(var hit:ranked) {
            var passages=pinned.get(hit.document().ref().range(null,null));
            if(passages==null) hits.add(hit);
            else {
                for(var doc:passages) hits.add(new EvidenceSearch.Hit(doc,hit.score(),List.of()));
                passages.clear();
            }
        }
        // The old index may be disabled or unavailable.
        for(var passages:pinned.values()) for(var doc:passages) hits.add(new EvidenceSearch.Hit(doc,0,List.of()));
        return hits;
    }
    private Optional<Document> lookup(String id,String account,Instant at,ProjectEvidence.Sources sources,Reference ref) {
        var docs=ProjectEvidence.local(ref)?evidence.sources(id,account,at,ref).documents():sources.documents();
        return docs.stream().filter(d->ref.sameVersion(d.ref()) && (ref.note()==null || d.reviews().stream().anyMatch(r->r.note().equals(ref.note())))).findFirst();
    }
    // Publishing may reuse a single cited project excerpt, never the rest of the private
    // answer, the prompt, a personal version or a GitLab response scoped to its author.
    Document sharedExcerpt(String project,String account,String chat,String citation) {
        var turn=saved(project,chat,account);
        if(!"complete".equals(runs.progress(chat).status())) throw new ResponseStatusException(CONFLICT);
        var scope=turn.result.scope();
        var ref=turn.result.answer().citations().stream()
            .filter(r->r.kind()==SourceKind.SHARED && EvidenceSearch.digest(sync.encode(r)).equals(citation))
            .filter(r->scope==null || !scope.strict() || scope.selected(r))
            .findFirst().orElseThrow(()->new ResponseStatusException(FORBIDDEN));
        return evidence.sources(project,account,turn.cutoff,ref).documents().stream()
            .filter(d->ref.sameVersion(d.ref())).map(d->slice(d,ref)).findFirst()
            .orElseThrow(()->new ResponseStatusException(NOT_FOUND));
    }
    record Position(int paragraph,int line) {}
    record Evidence(Document document,List<Document> history,Position position) {}
    private static Position position(String original,Reference ref) {
        if(ref.start()==null || ref.end()==null) return null;
        // Match the original manual paragraph separators. Offsets are UTF-16 indices
        // in that immutable version, independent of search chunks or ranking.
        var prefix=original.substring(0,ref.start());
        int paragraph=1+(int)Pattern.compile("\\R\\s*\\R").matcher(prefix).results().count();
        int line=1+(int)Pattern.compile("\\R").matcher(prefix).results().count();
        return new Position(paragraph,line);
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
        var scope=saved.result.scope();
        boolean strict=scope!=null && scope.strict();
        if(strict && !scope.selected(ref)) throw new ResponseStatusException(NOT_FOUND);
        var docs=strict?evidence.questionSources(id,account,saved.cutoff,scope).documents():
            evidence.sources(id,account,saved.cutoff,ref).documents();
        var doc=docs.stream().filter(d->ref.sameVersion(d.ref())).findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
        var versions=expand && !strict && !ProjectEvidence.local(ref) && !ProjectEvidence.ticket(ref)?
            evidence.sources(id,account,Instant.now(),ref).documents():List.<Document>of();
        return new Evidence(slice(doc,ref),versions,position(doc.text(),ref));
    }
}
