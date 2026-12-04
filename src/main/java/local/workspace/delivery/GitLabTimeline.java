package local.workspace.delivery;

import com.fasterxml.jackson.databind.JsonNode;
import java.time.Instant;
import java.util.*;

class GitLabTimeline {
    record Version(int mr,Instant at,String sha,String path,String blob) {}
    record Review(int mr,Instant at,String sha,String action,String actor,String note,String rules) {}
    record History(List<Version> versions,List<Review> reviews) {}
    private final GitLab git;
    GitLabTimeline(GitLab git) { this.git=git; }
    History load(String repository,String token,Integer changedMr) {
        var versions=new ArrayList<Version>();
        var reviews=new ArrayList<Review>();
        var merges=changedMr==null ? git.list(token,GitLab.project(repository)+"/merge_requests?scope=all&state=all")
            : List.of(git.get(token,GitLab.mr(repository,changedMr)));
        for (var merge : merges) {
            int iid=merge.required("iid").asInt();
            String mr=GitLab.mr(repository,iid);
            var revisions=git.list(token,mr+"/versions").stream()
                .sorted(Comparator.comparing(v->Instant.parse(v.required("created_at").asText()))).toList();
            var paths=new LinkedHashSet<String>();
            for (var v:revisions) {
                var detail=git.get(token,mr+"/versions/"+v.required("id").asLong());
                String sha=v.required("head_commit_sha").asText();
                Instant at=Instant.parse(v.required("created_at").asText());
                for (var diff:detail.path("diffs")) {
                    String path=diff.path("new_path").asText();
                    if(path.toLowerCase(Locale.ROOT).matches(".+\\.m(arkdown|d)$")) paths.add(path);
                }
                for(String path:paths) {
                    JsonNode file=git.optional(token,GitLab.file(repository,path,sha));
                    if(!file.isNull()) versions.add(new Version(iid,at,sha,path,file.required("blob_id").asText()));
                }
            }
            for (var n:git.list(token,mr+"/notes?sort=asc&order_by=created_at")) {
                if(!n.path("system").asBoolean()) continue;
                String action=switch(n.path("body").asText()) {
                    case "approved this merge request" -> "approval";
                    case "unapproved this merge request" -> "unapproval";
                    default -> "";
                };
                if(action.isEmpty()) continue;
                Instant at=Instant.parse(n.required("created_at").asText());
                var prior=revisions.stream().filter(v->!Instant.parse(v.get("created_at").asText()).isAfter(at)).toList();
                if(prior.isEmpty()) continue;
                String sha=prior.get(prior.size()-1).get("head_commit_sha").asText();
                reviews.add(new Review(iid,at,sha,action,n.path("author").path("username").asText(),n.get("id").asText(),""));
            }
            // Check the head around the rule read. Current rules are evidence only from observation time.
            var head=git.get(token,mr);
            JsonNode state=git.optional(token,mr+"/approval_state");
            var rules=state.path("rules");
            var mandatory=new ArrayList<JsonNode>();
            rules.forEach(r->{if(r.path("approvals_required").asInt()>0) mandatory.add(r);});
            if(!mandatory.isEmpty() && mandatory.stream().allMatch(r->r.path("approved").isBoolean())) {
                String sha=head.required("sha").asText();
                if(!sha.equals(git.get(token,mr).path("sha").asText())) continue;
                boolean approved=mandatory.stream().allMatch(r->r.get("approved").asBoolean());
                var actors=new TreeSet<String>();
                var labels=new ArrayList<String>();
                for(var r:mandatory) {
                    r.path("approved_by").forEach(u->actors.add(u.path("username").asText()));
                    labels.add(r.path("name").asText()+" "+r.path("approved_by").size()+"/"+r.get("approvals_required").asInt());
                }
                reviews.add(new Review(iid,Instant.now(),sha,approved?"rules_met":"rules_pending",
                    String.join("、",actors),"",String.join("；",labels)));
            }
        }
        return new History(versions,reviews);
    }
}
