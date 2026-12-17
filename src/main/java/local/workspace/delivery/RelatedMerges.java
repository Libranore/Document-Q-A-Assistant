package local.workspace.delivery;

import com.fasterxml.jackson.databind.JsonNode;
import java.util.*;
import java.util.regex.Pattern;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;
import static local.workspace.delivery.DeliveryTasks.*;

record RelatedMerges(RepositorySync sync,RepositorySync.Access source,int issue) {
    List<SelectedMerge> discover(String project,String account) {
        var git=sync.git;
        String path=GitLab.project(source.repository())+"/issues/"+issue;
        var ticket=git.optional(source.token(),path);
        if(ticket.path("iid").asInt()!=issue || ticket.path("project_id").asLong(source.id())!=source.id())
            throw new ResponseStatusException(NOT_FOUND);
        var related=new LinkedHashSet<MergeRequestId>();
        for(var mr:git.optionalList(source.token(),path+"/related_merge_requests"))
            related.add(new MergeRequestId(mr.path("target_project_id").asLong(mr.path("project_id").asLong()),mr.path("iid").asInt()));
        var result=new ArrayList<SelectedMerge>();
        for(long id:sync.associated(project,account)) {
            try {
                var repo=sync.verified(project,account,id);
                if(repo!=null) result.addAll(matches(repo,ticket,related));
            } catch(ResponseStatusException e) {
                if(!e.getStatusCode().is5xxServerError()) throw e;
                // A repository outage must not prevent manual selection or other recommendations.
            }
        }
        return result;
    }

    private List<SelectedMerge> matches(RepositorySync.Access repo,JsonNode ticket,Set<MergeRequestId> related) {
        var git=sync.git;
        var numbers=new LinkedHashSet<Integer>();
        for(var pick:related) if(pick.repositoryId()==repo.id()) numbers.add(pick.mr());
        for(var mr:git.optionalList(repo.token(),GitLab.project(repo.repository())+"/merge_requests?scope=all&state=all"))
            numbers.add(mr.path("iid").asInt());
        var result=new ArrayList<SelectedMerge>();
        for(int number:numbers) {
            if(number<=0) continue;
            String path=GitLab.mr(repo.repository(),number);
            var mr=git.optional(repo.token(),path);
            if(mr.path("iid").asInt()!=number || mr.path("target_project_id").asLong(repo.id())!=repo.id()) continue;
            boolean local=source.id()==repo.id();
            if(related.contains(new MergeRequestId(repo.id(),number)) ||
                mentions(mr.path("description").asText(""),source.repository(),"#",issue,local) ||
                mentions(ticket.path("description").asText(""),repo.repository(),"!",number,local) ||
                git.optionalList(repo.token(),path+"/closes_issues").stream().anyMatch(link->
                    link.path("iid").asInt()==issue && (link.hasNonNull("project_id")?link.path("project_id").asLong()==source.id():
                        ticket.hasNonNull("id") && ticket.get("id").equals(link.path("id")))))
                result.add(new SelectedMerge(repo.id(),repo.repository(),number));
        }
        return result;
    }

    private boolean mentions(String body,String repository,String symbol,int number,boolean local) {
        String url=sync.git.host+"/"+repository+"/-/"+(symbol.equals("#")?"issues":"merge_requests")+"/"+number;
        String ref=Pattern.quote(repository+symbol+number);
        return Pattern.compile("(?<![A-Za-z0-9_./-])(?:"+ref+"|"+Pattern.quote(url)+(local?"|"+symbol+number:"")+")(?![0-9])")
            .matcher(body).find();
    }
}
