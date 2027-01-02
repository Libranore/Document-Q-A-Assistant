package local.workspace.delivery;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.databind.JsonNode;
import java.time.*;
import java.time.temporal.TemporalAdjusters;
import java.util.*;
import java.util.regex.Pattern;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import static local.workspace.delivery.GitLabTimeline.*;
import static local.workspace.delivery.RepositorySync.*;

@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class ApprovalHistory {
    enum SourceKind { MERGE_REQUEST, ISSUE, SHARED, PERSONAL }
    record Reference(String repository,int mr,String sha,String path,String blob,Instant at,Integer start,Integer end,String note,SourceKind kind,Integer sourceNumber,
                     @JsonInclude(JsonInclude.Include.NON_NULL) Long repositoryId) {
        Reference {
            // Conversations saved by previous releases used mr as a source-specific number.
            if(kind==null) {
                kind="shared".equals(repository)?SourceKind.SHARED:"personal".equals(repository)?SourceKind.PERSONAL:
                    mr<0?SourceKind.ISSUE:SourceKind.MERGE_REQUEST;
                if(kind!=SourceKind.MERGE_REQUEST) { sourceNumber=Math.abs(mr); mr=0; }
            }
        }
        static Reference manual(SourceKind kind,String id,int version,String filename,Instant at) {
            return new Reference(kind==SourceKind.PERSONAL?"personal":"shared",0,"v"+version,filename,id,at,null,null,null,kind,version,null);
        }
        static Reference issue(String repo,Long repositoryId,int iid,String sha,String title,Instant at) {
            return new Reference(repo,0,sha,title,"issue-"+iid,at,null,null,null,SourceKind.ISSUE,iid,repositoryId);
        }
        Reference(String repository,Long repositoryId,int mr,String sha,String path,String blob,Instant at) {
            this(repository,mr,sha,path,blob,at,null,null,null,SourceKind.MERGE_REQUEST,null,repositoryId);
        }
        Reference range(Integer start,Integer end) {return new Reference(repository,mr,sha,path,blob,at,start,end,note,kind,sourceNumber,repositoryId);}
        Reference notice(String id) {return new Reference(repository,mr,sha,path,blob,at,null,null,id,kind,sourceNumber,repositoryId);}
        String sourceKey() {return repositoryId==null?repository:"gitlab:"+repositoryId;}
        boolean sameVersion(Reference other) {
            return sourceKey().equals(other.sourceKey()) && kind==other.kind && mr==other.mr &&
                Objects.equals(sourceNumber,other.sourceNumber) && sha.equals(other.sha) && blob.equals(other.blob) &&
                path.equals(other.path) && Objects.equals(at,other.at);
        }
    }
    record BusinessRange(int start,int end,List<String> names) {}
    record Context(String branch,String target,List<Integer> issues,List<String> modules,List<BusinessRange> ranges,String selected) {
        Context(String branch,String target,List<Integer> issues,List<String> modules) {
            this(branch,target,issues,modules,List.of(),"");
        }
        List<String> at(int offset) {
            return ranges.stream().filter(r->r.start<=offset && r.end>offset).map(BusinessRange::names).findFirst().orElse(modules);
        }
        boolean accepts(int offset) {return selected==null || selected.isBlank() || at(offset).contains(selected);}
        Context passage(int offset) {return new Context(branch,target,issues,at(offset));}
        static final Context EMPTY=new Context("","",List.of(),List.of());
    }
    record Document(Reference ref,String text,List<Review> reviews,String fileUrl,String mrUrl,Context context,String heading) {
        Document(Reference ref,String text,List<Review> reviews,String fileUrl,String mrUrl,Context context) {
            this(ref,text,reviews,fileUrl,mrUrl,context,"");
        }
        Document(Reference ref,String text,List<Review> reviews,String fileUrl,String mrUrl) {
            this(ref,text,reviews,fileUrl,mrUrl,Context.EMPTY);
        }
    }
    record Answer(String text,List<Reference> citations,boolean partial,String keywordNotice) {
        Answer {keywordNotice=Objects.requireNonNullElse(keywordNotice,"");}
        Answer(String text,List<Reference> citations,boolean partial) {this(text,citations,partial,"");}
        Answer(String text,List<Reference> citations) {this(text,citations,false);}
    }
    private final RepositorySync sync;
    ApprovalHistory(RepositorySync sync) { this.sync=sync; }
    private static final Map<String,String> LABELS=Map.of("approved","已获批","rules_met","已获批",
        "unapproved","整体批准已撤回","rules_pending","审批规则尚未满足","approval","个人批准","unapproval","个人撤回");
    static String label(Review review) { return LABELS.get(review.action()); }
    static boolean overall(Review r) {return Set.of("approved","unapproved","rules_pending","rules_met").contains(r.action());}
    List<Document> documents(String id,String account,Instant cutoff,String path,Access access) {
        return documents(id,account,cutoff,path,access,false);
    }
    List<Document> documents(String id,String account,Instant cutoff,String path,Access access,boolean currentReview) {
        return documents(id,account,cutoff,path,access,currentReview,null);
    }
    List<Document> documents(String id,String account,Instant cutoff,String path,Access access,boolean currentReview,
                             ProjectEvidence.Merge selected) {
        var stored=selected==null?sync.history(id,account,access):sync.material(id,account,access,selected);
        var candidates=stored.versions().stream().filter(v->selected==null ||
            v.mr()==selected.mr() && v.sha().equals(selected.sha())).filter(v->!v.at().isAfter(cutoff) && (path==null || v.path().equals(path))).toList();
        var events=new ArrayList<>(stored.reviews());
        events.addAll(selected==null?sync.hooks(id,access):sync.materialHooks(id,access,selected));
        var result=new ArrayList<Document>();
        var mrAccess=new HashMap<Integer,JsonNode>();
        var readableIssues=new HashMap<Integer,JsonNode>();
        var issueLinks=new HashMap<Integer,List<Integer>>();
        var ruleAccess=new HashMap<String,JsonNode>();
        for(var v:candidates) {
            String mr=GitLab.mr(access.repository(),v.mr());
            var merge=mrAccess.computeIfAbsent(v.mr(),k->sync.git.optional(access.token(),mr));
            if(merge.isNull()) continue;
            var file=sync.git.optional(access.token(),GitLab.file(access.repository(),v.path(),v.sha()));
            if(!file.path("blob_id").asText().equals(v.blob())) continue;
            var readable=new ArrayList<Review>();
            for(var event:events) {
                if(event.mr()!=v.mr() || !event.sha().equals(v.sha()) || event.at().isAfter(cutoff)) continue;
                if(!event.note().isEmpty()) {
                    var note=sync.git.optional(access.token(),mr+"/notes/"+event.note());
                    if(Set.of("hold","resume","adoption","discussion","suggestion").contains(event.action())) {
                        boolean responsible=event.actor().equals(merge.path("author").path("username").asText());
                        for(var assignee:merge.path("assignees")) responsible |= event.actor().equals(assignee.path("username").asText());
                        String body=note.path("body").asText();
                        if(!event.actor().isBlank() && (responsible || Set.of("discussion","suggestion").contains(event.action())) && note.path("author").path("username").asText().equals(event.actor()) &&
                            GitLabTimeline.notice(body).equals(event.action()) && !Instant.parse(note.path("updated_at").asText(note.path("created_at").asText())).isAfter(cutoff))
                            readable.add(new Review(event.mr(),event.at(),event.sha(),event.action(),event.actor(),event.note(),body));
                        continue;
                    }
                    if(!note.path("system").asBoolean() || !note.path("author").path("username").asText().equals(event.actor())) continue;
                } else {
                    String source=mr+(event.action().startsWith("rules_")?"/approval_state":"/approvals");
                    var visible=ruleAccess.computeIfAbsent(source,k->sync.git.optional(access.token(),k));
                    if(visible.isNull()) continue;
                    // Webhook delivery can lag behind a withdrawal. Never override live denial with an old event.
                    if(currentReview && event.action().equals("approved") && !visible.path("approved").asBoolean()) continue;
                    if(currentReview && event.action().startsWith("rules_")) {
                        // A past observation is not proof that today's mandatory rules still approve this SHA.
                        var live=GitLabTimeline.ruleReview(v.mr(),merge.path("sha").asText(),visible);
                        if(live==null || !live.sha().equals(v.sha()) || !live.action().equals(event.action()) ||
                            !live.actor().equals(event.actor()) || !live.rules().equals(event.rules())) continue;
                    }
                }
                readable.add(event);
            }
            readable.sort(Comparator.comparing(Review::at));
            var ref=new Reference(access.repository(),selected==null?access.referenceId():Long.valueOf(selected.repositoryId()),v.mr(),v.sha(),v.path(),v.blob(),v.at());
            String base=sync.git.host+"/"+access.repository()+"/-/"; String encoded=Arrays.stream(v.path().split("/")).map(GitLab::encode).collect(java.util.stream.Collectors.joining("/"));
            result.add(new Document(ref,GitLab.original(file),readable,base+"blob/"+v.sha()+"/"+encoded,base+"merge_requests/"+v.mr(),
                new Context(merge.path("source_branch").asText(),merge.path("target_branch").asText(),
                    selected!=null?List.of():issueLinks.computeIfAbsent(v.mr(),key->linkedIssues(access,mr,readableIssues)),
                    v.modules()==null?List.of():v.modules())));
        }
        result.sort(Comparator.comparing(d->d.ref.at));
        return result;
    }
    private List<Integer> linkedIssues(Access access,String mr,Map<Integer,JsonNode> readable) {
        var result=new LinkedHashSet<Integer>();
        for(var link:sync.git.optionalList(access.token(),mr+"/closes_issues")) {
            int iid=link.path("iid").asInt();
            if(iid<=0 || !(link.hasNonNull("project_id") || link.hasNonNull("id"))) continue;
            var local=readable.computeIfAbsent(iid,n->sync.git.optional(access.token(),
                GitLab.project(access.repository())+"/issues/"+n));
            if(local.path("iid").asInt()!=iid) continue;
            if(link.hasNonNull("project_id") && !link.get("project_id").equals(local.path("project_id"))) continue;
            if(link.hasNonNull("id") && !link.get("id").equals(local.path("id"))) continue;
            result.add(iid);
        }
        return List.copyOf(result);
    }
    static boolean contentQuestion(String q) {
        return q.matches("(?s).*(写了什么|写的什么|说了什么|原文|文档内容|手册内容|如何操作).*") &&
            !q.matches("(?s).*(批准|获批|审批|暂缓|生效).*");
    }
    Answer investigate(String question,DecisionInquiry.Plan plan,List<EvidenceSearch.Hit> hits,Instant cutoff,
                       ProjectEvidence.Scope scope,String depth) {
        return investigate(question,plan,hits,cutoff,scope,depth,new HashMap<>());
    }
    // Collect decision facts only while rechecking readable passages. A search score,
    // a personal review or a file name cannot establish approval of a requirement.
    record Decision(Instant approvedAt,String approvedSha,String relation) {}
    Answer investigate(String question,DecisionInquiry.Plan plan,List<EvidenceSearch.Hit> hits,Instant cutoff,
                       ProjectEvidence.Scope scope,String depth,Map<Reference,Decision> decisions) {
        var base=answer(question,plan,hits,cutoff,decisions);
        if(!"deep".equals(depth) || hits.isEmpty()) return base;
        // Keep the primary decision and its references. Compare only passages already
        // ranked inside the effective scope; pin each version for later reauthorization.
        var refs=new LinkedHashSet<>(base.citations());
        var lines=new ArrayList<String>();
        var ordered=hits.stream().sorted(Comparator.comparing(h->!scope.selected(h.document().ref()))).toList();
        boolean clipped=base.text().length()>480 || ordered.size()>16;
        if(!clipped) lines.add(base.text());
        var variants=new HashSet<String>();
        for(var hit:ordered.stream().limit(16).toList()) {
            var doc=hit.document();
            var ref=doc.ref();
            String body=doc.text().strip();
            variants.add(body);
            if(ordered.size()==1 && !clipped) break;
            refs.add(ref);
            if(body.length()>360) {
                clipped=true;
                var focus=Pattern.compile("冲突|例外|不得|禁止|未通过|失败|[0-9]+\\s*(?:次|秒|天)").matcher(body);
                int center=focus.find()?focus.start():body.length()-90;
                int start=Math.min(Math.max(180,center-65),body.length()-160);
                body=body.substring(0,160)+" … "+body.substring(start,start+160)+" …";
            }
            lines.add(ref.path()+" · "+ref.sha()+" · "+body);
        }
        if(variants.size()>1) lines.add(0,"来源或版本表述有差异，请核对是否冲突及各自适用条件。");
        if(clipped) lines.add(0,"长内容已截断，仅列相关片段，未展示部分请核对原文，不能据此确认审批。");
        return new Answer(String.join("\n",lines),List.copyOf(refs),clipped);
    }

    Answer answer(String question,DecisionInquiry.Plan plan,List<EvidenceSearch.Hit> hits,Instant cutoff) {
        return answer(question,plan,hits,cutoff,new HashMap<>());
    }
    private Answer answer(String question,DecisionInquiry.Plan plan,List<EvidenceSearch.Hit> hits,Instant cutoff,
                          Map<Reference,Decision> decisions) {
        if(QuickLookup.quick(question)) return QuickLookup.quote(hits);
        var groups=new LinkedHashMap<String,List<EvidenceSearch.Hit>>();
        for(var hit:hits) {
            var ref=hit.document().ref();
            groups.computeIfAbsent(ProjectEvidence.local(ref)?"本地资料":ref.repository(),k->new ArrayList<>()).add(hit);
        }
        if(groups.size()<2) return sourceAnswer(question,plan,hits,cutoff,decisions);
        var lines=new ArrayList<String>();
        var citations=new ArrayList<Reference>();
        groups.forEach((name,group)->{
            var result=sourceAnswer(question,plan,group,cutoff,decisions);
            lines.add(name+" · "+result.text);
            citations.addAll(result.citations);
        });
        return new Answer(String.join("\n",lines),citations);
    }
    private Answer sourceAnswer(String question,DecisionInquiry.Plan plan,List<EvidenceSearch.Hit> hits,Instant cutoff,Map<Reference,Decision> decisions) {
        String scope=plan.scope().isBlank()?EvidenceSearch.environment(question):plan.scope();
        if(hits.isEmpty()) return new Answer(scope.isBlank()?"目前没有可核实的项目依据。":"在当前可读资料中无法确认"+scope+"的获批要求。",List.of());
        boolean code=plan.intent().equals("code");
        var first=hits.get(0);
        if(contentQuestion(question)) return new Answer(first.document().text(),List.of(first.document().ref()));
        var eligible=hits.stream().filter(h->!ProjectEvidence.local(h.document().ref()) && !ProjectEvidence.ticket(h.document().ref())).toList();
        if(!code) eligible=eligible.stream().filter(h->EvidenceSearch.coversRequirement(question,h.document())).toList();
        if(eligible.isEmpty() || first.score()>eligible.get(0).score()*1.8) {
            return new Answer("可核实的原文："+first.document().text()+" — 缺少覆盖所问要求及版本的正式审批依据。",List.of(first.document().ref()));
        }
        var paths=new LinkedHashSet<String>();
        double threshold=eligible.get(0).score()*0.80;
        for(var h:eligible) if(h.score()>=threshold) paths.add(h.document().ref().path());
        var docs=eligible.stream().map(EvidenceSearch.Hit::document).filter(d->paths.contains(d.ref.path))
            .sorted(Comparator.comparing((Document d)->d.ref.at).thenComparing(d->d.ref.path)).toList();
        if(code) {
            var latest=docs.get(docs.size()-1);
            var personal=latest.reviews.stream().filter(r->r.action().equals("approval")).toList();
            String msg=personal.isEmpty()?"尚未找到对这一提交的个人审阅记录。":"该提交有个人批准记录："+personal.get(personal.size()-1).actor()+"。";
            return new Answer("最新可查提交 "+latest.ref.sha+"。"+msg,List.of(latest.ref));
        }
        var versions=new LinkedHashMap<String,List<Document>>();
        for(var d:docs) versions.computeIfAbsent(d.ref.path+"/"+d.ref.mr+"/"+d.ref.blob,k->new ArrayList<>()).add(d);
        var parts=new ArrayList<String>();
        var refs=new LinkedHashSet<Reference>();
        var latest=docs.get(docs.size()-1);
        var approvedDocs=new ArrayList<Document>();
        var noticeRefs=new HashMap<Review,Reference>();
        var notices=new ArrayList<Review>();
        boolean reason=plan.intent().equals("reason");
        String latestKey=latest.ref.path+"/"+latest.ref.mr+"/"+latest.ref.blob;
        Review latestStatus=null;
        for(var entry:versions.entrySet()) {
            var group=entry.getValue();
            var doc=group.get(group.size()-1);
            var events=group.stream().flatMap(d->d.reviews.stream()).sorted(Comparator.comparing(Review::at)).toList();
            Review state=documentStatus(events);
            String summary="待核实，缺少当时的整体审批依据";
            if(state!=null) {
                summary=label(state)+(state.rules().isEmpty()?"":"（"+state.rules()+"）");
                for(var version:group) if(version.ref.sha.equals(state.sha())) refs.add(version.ref);
            } else if(events.stream().anyMatch(e->label(e)!=null)) {
                summary=label(events.stream().filter(e->label(e)!=null).reduce((a,b)->b).orElseThrow())+"，缺少当时的审批规则，无法确认整体获批";
            }
            refs.add(doc.ref);
            parts.add(doc.text+" — "+summary);
            if(state!=null && approved(state)) {
                approvedDocs.add(doc);
                decisions.put(doc.ref,new Decision(state.at(),state.sha(),""));
                var hit=eligible.stream().filter(h->h.document().ref.equals(doc.ref)).findFirst().orElseThrow();
                var firstApproval=events.stream().filter(ApprovalHistory::approved).findFirst().orElse(state);
                for(var condition:hit.conditions()) {
                    if(!condition.ref.equals(doc.ref)) {
                        parts.add("该版本的生效条件："+condition.text);
                        refs.add(condition.ref);
                    }
                    String timing=effectiveAt(condition.text,firstApproval.at(),cutoff);
                    if(!timing.isEmpty()) parts.add(timing);
                }
                for(var source:group) for(var event:source.reviews)
                    if((event.action().equals("hold") || event.action().equals("resume")) && !event.at().isBefore(firstApproval.at())) {
                        notices.add(event); noticeRefs.put(event,source.ref.notice(event.note()));
                    }
            }
            for(var source:group) for(var event:source.reviews) {
                if(event.action().equals("suggestion") && refs.add(source.ref.notice(event.note())))
                    parts.add("待审修改建议（尚未获批）："+event.rules());
            }
            if(reason) {
                // A participant's suggestion is not the team's rationale. Only use a
                // responsible reviewer's explicit adoption on the approved document.
                var adoption=events.stream().filter(e->e.action().equals("adoption") && state!=null && approved(state))
                    .reduce((a,b)->b);
                var discussion=events.stream().filter(e->e.action().equals("discussion")).reduce((a,b)->b);
                adoption.or(()->discussion).ifPresent(note->{
                    var source=group.stream().filter(d->d.ref.sha.equals(note.sha())).findFirst().orElseThrow();
                    refs.add(source.ref.notice(note.note()));
                    parts.add((adoption.isPresent()?"有记录的采纳理由：":"讨论中提到：")+note.rules());
                });
                if(adoption.isEmpty()) parts.add("最终采纳原因未明确。");
            }
            if(entry.getKey().equals(latestKey)) latestStatus=state;
        }
        if(parts.size()>1) {
            if(latestStatus!=null && latestStatus.action().equals("unapproved"))
                parts.add("修订的批准已撤回，尚无依据确认旧版已恢复生效。");
            else if(approvedDocs.size()>1 && approvedDocs.stream().map(Document::text).distinct().count()>1) {
                boolean replaces=latestStatus!=null && approved(latestStatus) && approvedDocs.stream()
                    .filter(d->!latest.ref.equals(d.ref)).allMatch(d->supersedes(latest,d));
                for(var approved:approvedDocs) {
                    var decision=decisions.get(approved.ref);
                    decisions.put(approved.ref,new Decision(decision.approvedAt,decision.approvedSha,
                        !replaces?"conflict":approved==latest?"replaces":"previous"));
                }
                if(replaces) parts.add("获批修订按原文所列时间与条件替代旧决定："+latest.text);
                else {
                    parts.add("获批决定存在差异，无法确定替代关系或当前规则。");
                    if(approvedDocs.stream().map(d->d.context.branch()).filter(s->!s.isBlank()).distinct().count()>1)
                        parts.add("请选择所问的分支或合并请求。");
                }
            }
        }
        if(!notices.isEmpty()) {
            var notice=Collections.max(notices,Comparator.comparing(Review::at));
            parts.add("开发安排（"+notice.at()+"）："+notice.rules()); refs.add(noticeRefs.get(notice));
        }
        if(question.matches("(?s).*(线上实际|实际部署|实际上线|上线了吗|线上行为|实际生效).*"))
            parts.add("缺少对应环境的部署或运行证据，无法确认线上实际行为。");
        return new Answer(String.join("\n",parts),List.copyOf(refs));
    }
    private static String effectiveAt(String condition,Instant approval,Instant cutoff) {
        var zone=ZoneId.of("Asia/Shanghai");
        var asOf=cutoff.atZone(zone).toLocalDate();
        LocalDate start=null;
        var absolute=Pattern.compile("(\\d{4})[-年](\\d{1,2})[-月](\\d{1,2})").matcher(condition);
        try {
            if(absolute.find()) start=LocalDate.of(Integer.parseInt(absolute.group(1)),Integer.parseInt(absolute.group(2)),Integer.parseInt(absolute.group(3)));
            else {
                var weekday=Pattern.compile("下周([一二三四五六日天])").matcher(condition);
                if(weekday.find()) start=approval.atZone(zone).toLocalDate().with(TemporalAdjusters.previousOrSame(DayOfWeek.MONDAY))
                    .plusWeeks(1).plusDays("一二三四五六日".indexOf(weekday.group(1).replace("天","日")));
            }
        } catch(DateTimeException ignored) { /* Keep the quoted condition when its date cannot be resolved. */ }
        if(start!=null && asOf.isBefore(start)) return "截至查询日，该版已批准，约定起始日 "+start+" 尚未到达。";
        if(condition.matches(".*(?:发布|上线|部署|验收)(?:完成|成功)?后.*")) return "生效仍取决于原文所述事件，尚缺该事件完成的依据。";
        return start!=null?"截至查询日，已到约定起始日 "+start+"。":"";
    }
    private static boolean supersedes(Document latest,Document prior) {
        String rule=latest.text;
        if(!latest.ref.at.isAfter(prior.ref.at) || !rule.matches("(?s).*(取代|替代|代替|废止|由.{1,30}改为).*")
            || rule.matches("(?s).*(不替代|尚未替代|建议替代|拟替代|是否替代).*")) return false;
        if(!Objects.equals(latest.context.branch,prior.context.branch)) return false;
        var directive=Pattern.compile("(?:取代|替代|代替|废止)([^，。；;]+)|由([^，。；;]+?)改为").matcher(rule);
        if(!directive.find()) return false;
        String object=(directive.group(1)!=null?directive.group(1):directive.group(2)).replace(" ","");
        if(object.contains(prior.ref.path) || object.contains(prior.ref.sha)) return true;
        if(latest.ref.path.equals(prior.ref.path) && object.matches("(旧版|前版|原有|原版|之前的)(规定|决定|规则|方案)?")) return true;
        var value=Pattern.compile("[0-9]+\\s*(?:次|天|分钟|小时|秒|%)").matcher(prior.text);
        if(!value.find()) return false;
        String oldValue=value.group().replace(" ","");
        // A number in a different clause (e.g. a login limit) cannot identify the payment decision.
        String branch=Pattern.quote(latest.context.branch);
        return object.matches("(?:"+branch+"分支)?(?:原(?:来的)?|旧版)?"+Pattern.quote(oldValue)+"(?:的)?(?:规则|规定|方案)?")
            || object.contains(prior.text.replace(" ","").replace("。",""));
    }
    private static boolean approved(Review event) {
        return event.action().equals("approved") || event.action().equals("rules_met");
    }
    static Review documentStatus(List<Review> events) {
        Review state=null;
        for(var event:events) {
            if(event.action().equals("unapproval") && state!=null && approved(state)) {
                state=null;
            } else if(overall(event)) {
                // A pending review on a newer code-only head does not undo an earlier review of this blob.
                boolean newCodePending=event.action().equals("rules_pending") && state!=null && approved(state)
                    && !state.sha().equals(event.sha());
                if(!newCodePending) state=event;
            }
        }
        return state;
    }
}