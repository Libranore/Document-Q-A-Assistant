package local.workspace.delivery;

import java.util.*;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;
import static local.workspace.delivery.ProjectEvidence.Scope;

// Capture only a digest. A sync can refresh its lease without changing any version or approval.
@Component
@ConditionalOnProperty(name="delivery.jdbc-url")
class DeepEvidence {
    private final DeliveryDatabase data;
    private final RepositorySync sync;

    DeepEvidence(DeliveryDatabase data,RepositorySync sync) {
        this.data=data;
        this.sync=sync;
    }

    // Use the last synchronized approval as the expected value. An external change
    // can precede its webhook. Check the head again after reading current rules.
    boolean current(String project,String account,Scope scope,List<ApprovalHistory.Reference> citations) {
        var targets=new TreeMap<Long,Set<Integer>>();
        if(scope.repositoryId()!=null && scope.repositoryId()>0) {
            var numbers=targets.computeIfAbsent(scope.repositoryId(),ignored->new TreeSet<>());
            if(scope.mr()!=null) numbers.add(scope.mr());
        }
        for(var merge:scope.merges())
            targets.computeIfAbsent(merge.repositoryId(),ignored->new TreeSet<>()).add(merge.mr());
        for(var ref:citations) {
            if(ProjectEvidence.local(ref)) continue;
            var number=ref.repositoryId();
            if(number==null) {
                var primary=sync.verified(project,account,null);
                if(primary==null || !ref.repository().equals(primary.repository())) return false;
                number=primary.id();
            }
            var numbers=targets.computeIfAbsent(number,ignored->new TreeSet<>());
            if(ref.mr()>0) numbers.add(ref.mr());
        }
        for(var entry:targets.entrySet()) {
            var access=sync.verified(project,account,entry.getKey());
            if(access==null || !access.healthy()) return false;
            var history=sync.history(project,account,access);
            for(int mr:entry.getValue()) {
                var prior=history.reviews().stream().filter(r->r.mr()==mr && r.action().startsWith("rules_"))
                    .max(Comparator.comparing(GitLabTimeline.Review::at)).orElse(null);
                if(prior==null) continue;
                String path=GitLab.mr(access.repository(),mr);
                var rules=sync.git.optional(access.token(),path+"/approval_state");
                var head=sync.git.optional(access.token(),path);
                var live=GitLabTimeline.ruleReview(mr,head.path("sha").asText(),rules);
                if(live==null || !prior.sha().equals(live.sha()) || !prior.action().equals(live.action())
                        || !prior.actor().equals(live.actor()) || !prior.rules().equals(live.rules())) return false;
            }
        }
        return true;
    }

    String revision(String project,String account,Scope scope) {
        var facts=new ArrayList<Object>();
        facts.add(data.db.queryForList("""
            select coalesce(v.revision,'initial') from delivery_member m
            left join delivery_membership_revision v on m.project=v.project and m.account=v.account
            where m.project=? and m.account=? and m.accepted
            """,String.class,project,account));
        if(scope.repositoryId()==null || scope.repositoryId()==0) {
            var selected=new HashSet<String>();
            for(var page:scope.pages()) selected.add(page.document().toString());
            data.db.query("""
                select d.id,v.number from delivery_document d join delivery_document_version v on d.id=v.document
                where d.project=? and not v.withdrawn and v.published<=current_timestamp order by d.id,v.number
                """,r->{
                    if(!scope.strict() || selected.contains(r.getString(1))) facts.add(List.of(r.getString(1),r.getInt(2)));
                },project);
            if(!scope.strict()) facts.add(data.db.queryForList("""
                select v.id from project_manual m join manual_version v on m.id=v.project_id
                where m.owner=? and v.status='READY' and not v.archived order by v.id
                """,UUID.class,account));
        }
        if(!Objects.equals(scope.repositoryId(),0L) && (!scope.strict() || !scope.merges().isEmpty())) {
            facts.add(sync.personal.revision(account));
            facts.add(data.db.queryForList("select generation from delivery_connection where project=? and account=? and not paused",
                String.class,project,account));
            data.db.query("""
                select r.repository_id,r.path,s.healthy,s.versions,s.reviews from delivery_repository r
                left join delivery_repository_sync s on r.project=s.project and r.instance=s.instance
                    and r.repository_id=s.repository_id and s.account=?
                where r.project=? and r.instance=? and r.attached order by r.repository_id
                """,r->{
                    long id=r.getLong(1);
                    if(scope.repositoryId()!=null && scope.repositoryId()!=id) return;
                    if(scope.strict() && scope.merges().stream().noneMatch(m->m.repositoryId()==id)) return;
                    facts.add(Arrays.asList(id,r.getString(2),r.getBoolean(3),r.getString(4),r.getString(5)));
                },account,project,sync.git.host);
        }
        return EvidenceSearch.digest(sync.encode(facts));
    }
}
