package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import java.util.*;
import local.workspace.Conversations;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
@RequestMapping("/api/workbench/search")
class GlobalSearch {
    private final DeliveryDatabase data;
    private final PrivateProjects projects;
    private final ProjectQuestions questions;
    private final Conversations conversations;
    private final DeliveryTasks tasks;
    private final RepositorySync sync;

    GlobalSearch(DeliveryDatabase data, PrivateProjects projects, ProjectQuestions questions,
                 Conversations conversations, DeliveryTasks tasks, RepositorySync sync) {
        this.data=data;
        this.projects=projects;
        this.questions=questions;
        this.conversations=conversations;
        this.tasks=tasks;
        this.sync=sync;
    }

    record Query(String query, String after) {}
    record Open(String key) {}
    record Item(String key,String group,String title,String project,String space,String version,String id) {}
    record Page(List<Item> items,String next,boolean partial) {}
    record Detail(Item item,String text,String url) {}
    private static final int LIMIT=10;

    @PostMapping
    Page find(@RequestBody Query input,HttpServletRequest request) {
        if(input.query()==null || input.query().length()>200 || input.query().isBlank())
            throw new ResponseStatusException(BAD_REQUEST);
        var results=collect(request,input.query().strip().toLowerCase(Locale.ROOT),null);
        var items=results.matches.values().stream().map(Detail::item).toList();
        int begin=0;
        if(input.after()!=null) {
            // Never reuse a position when the boundary object has been withdrawn.
            while(begin<items.size() && !items.get(begin).key().equals(input.after())) begin++;
            if(begin==items.size()) throw new ResponseStatusException(CONFLICT);
            begin++;
        }
        int end=Math.min(items.size(),begin+LIMIT);
        return new Page(items.subList(begin,end),end<items.size()?items.get(end-1).key():null,results.partial);
    }

    @PostMapping("/open")
    Detail open(@RequestBody Open input,HttpServletRequest request) {
        if(input.key()==null || !input.key().matches("[a-f0-9]{64}")) throw new ResponseStatusException(BAD_REQUEST);
        var result=collect(request,"",input.key()).matches.values().stream().findFirst();
        return result.orElseThrow(()->new ResponseStatusException(NOT_FOUND));
    }

    // A key is a locator only. Rebuild the visible set on every request, including direct access.
    private static class Results {
        final String account,query,selected;
        final Map<String,Detail> matches=new TreeMap<>();
        boolean partial;

        Results(String account,String query,String selected) {
            this.account=account;
            this.query=query;
            this.selected=selected;
        }

        void add(int order,String group,PrivateProjects.Project source,String id,String version,
                 String title,String body,String url) {
            String space=source==null?"个人空间":source.name();
            String project=source==null?null:source.id();
            String identity=order+"/"+project+"/"+id+"/"+version;
            String key=EvidenceSearch.digest(account+"/"+(source==null?"":source.membershipRevision())+"/"+identity);
            if(selected!=null && !selected.equals(key)) return;
            if(selected==null && !title.toLowerCase(Locale.ROOT).contains(query) &&
                !body.toLowerCase(Locale.ROOT).contains(query) && !id.equalsIgnoreCase(query)) return;
            var item=new Item(key,group,title,project,space,version,id);
            matches.put(identity,new Detail(item,selected==null?"":body,url));
        }
    }

    private Results collect(HttpServletRequest request,String query,String selected) {
        String account=Accounts.current(request);
        var results=new Results(account,query,selected);
        var joined=projects.list(request).stream().filter(PrivateProjects.Project::accepted).toList();
        for(var p:joined) {
            results.add(0,"项目",p,p.id(),"",p.name(),"",null);
            var readable=gitlab(p,results);
            for(var row:questions.searchableHistory(p.id(),account,readable)) {
                var custom=row.organization().title();
                results.add(4,"本人会话",p,row.id(),"项目问答",custom==null?row.question():custom,row.question(),null);
            }
            for(var task:tasks.list(p.id(),request)) {
                String state=switch(task.status()) {
                    case DRAFT -> "草稿";
                    case IN_PROGRESS -> "进行中";
                    case COMPLETED -> "已完成";
                    case CANCELLED -> "已取消";
                };
                results.add(2,"任务",p,task.id(),state,"交付任务 · "+task.id().substring(0,8)+" · "+task.owner(),state,null);
            }
        }
        // Read originals after remote checks. Never use a stale index highlight, count or title.
        for(var p:joined) {
            data.db.query("""
                select d.id,v.number,v.filename,v.body from delivery_document d
                join delivery_document_version v on d.id=v.document
                where d.project=? and not v.withdrawn and v.published<=current_timestamp
                """,r->{results.add(1,"文档与需求",p,r.getString(1),"V"+r.getInt(2),
                r.getString(3),r.getString(4),null);},p.id());
        }
        data.db.query("""
            select m.id,v.version_number,v.filename,v.source_text from project_manual m
            join manual_version v on v.project_id=m.id where m.owner=? and v.status='READY' and not v.archived
            """,r->{results.add(1,"文档与需求",null,r.getString(1),"V"+r.getInt(2),
            r.getString(3),r.getString(4),null);},account);
        for(var entry:conversations.list()) {
            String title=entry.organization()==null?null:entry.organization().title();
            results.add(4,"本人会话",null,entry.id().toString(),"个人问答",title==null?entry.question():title,entry.question(),null);
        }
        if(!joined.equals(projects.list(request).stream().filter(PrivateProjects.Project::accepted).toList()))
            throw new ResponseStatusException(CONFLICT);
        return results;
    }

    private Map<Long,String> gitlab(PrivateProjects.Project p,Results results) {
        var readable=new HashMap<Long,String>();
        for(long number:sync.repositories(p.id())) {
            try {
                var access=sync.verified(p.id(),results.account,number);
                if(access==null || !access.healthy() || !GitLab.validPath(access.repository())) {
                    results.partial=true;
                    continue;
                }
                var checked=new Results(results.account,results.query,results.selected);
                for(String kind:List.of("issues","merge_requests")) {
                    boolean issue=kind.equals("issues");
                    String repo=access.repository();
                    var rows=sync.git.list(access.token(),GitLab.project(repo)+"/"+kind+"?scope=all");
                    for(var row:rows) {
                        int iid=row.path("iid").asInt();
                        if(iid<=0 || row.path("project_id").asLong(number)!=number) continue;
                        String label=(issue?"#":"!")+iid;
                        if(results.query.matches("[#!][0-9]+") && !results.query.equals(label)) continue;
                        if(!row.hasNonNull(issue?"updated_at":"sha")) {
                            row=sync.git.optional(access.token(),GitLab.project(repo)+"/"+kind+"/"+iid);
                            if(row.path("iid").asInt()!=iid || row.path("project_id").asLong(number)!=number) {
                                results.partial=true;
                                continue;
                            }
                        }
                        String title=repo+" "+label+" "+row.path("title").asText("");
                        String version=row.path("sha").asText(row.path("updated_at").asText("版本待核实"));
                        checked.add(3,"GitLab",p,number+label,version,title,row.path("description").asText(""),
                            sync.git.host+"/"+repo+"/-/"+kind+"/"+iid);
                    }
                }
                var latest=sync.verified(p.id(),results.account,number);
                if(latest!=null && latest.healthy() && access.token().equals(latest.token()) &&
                    access.repository().equals(latest.repository()) && Objects.equals(access.generation(),latest.generation())) {
                    readable.put(number,access.repository());
                    results.matches.putAll(checked.matches);
                } else results.partial=true;
            } catch(ResponseStatusException unavailable) {
                results.partial=true;
            }
        }
        return readable;
    }
}
