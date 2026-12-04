package local.workspace.delivery;

import com.fasterxml.jackson.core.type.TypeReference;
import jakarta.servlet.http.HttpServletRequest;
import java.time.*;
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
    record Question(String question,String asOf) {}
    record Citation(String path,String sha,String href) {}
    record Chat(String id,String question,String answer,List<Citation> citations) {}
    record Evidence(Document document,List<Document> history) {}
    private final PrivateProjects projects;
    private final DeliveryDatabase data;
    private final ApprovalHistory history;
    private final RepositorySync sync;
    ProjectQuestions(PrivateProjects projects,DeliveryDatabase data,ApprovalHistory history,RepositorySync sync) {
        this.projects=projects; this.data=data; this.history=history; this.sync=sync;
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
    private static List<Citation> citations(String id,String chat,List<Reference> refs) {
        var result=new ArrayList<Citation>();
        for(var ref:refs) result.add(new Citation(ref.path(),ref.sha(),"/api/projects/"+id+"/conversations/"+chat+"/evidence/"+result.size()));
        return result;
    }
    @PostMapping(value="/questions",consumes="application/json")
    Chat ask(@PathVariable String id,@RequestBody Question input,HttpServletRequest request) {
        String account=Accounts.current(request);
        projects.require(id,account);
        if(input.question==null || input.question.isBlank() || input.question.length()>500) throw new ResponseStatusException(BAD_REQUEST);
        String key=UUID.randomUUID().toString();
        Instant at=cutoff(input);
        Answer answer;
        try { answer=history.answer(input.question,history.documents(id,account,at,null)); }
        catch(ResponseStatusException e) {
            if(e.getStatusCode()==NOT_FOUND) throw e;
            answer=new Answer("GitLab 资料目前无法读取，本次仅查本地资料。",List.of());
        }
        projects.require(id,account);
        data.db.update("insert into delivery_chat values(?,?,?,?,?,?)",key,id,account,input.question,at.toString(),sync.encode(answer));
        return new Chat(key,input.question,answer.text(),citations(id,key,answer.citations()));
    }
    private record Saved(String question,Instant cutoff,Answer answer) {}
    private Saved saved(String id,String key,String account) {
        projects.require(id,account);
        return data.db.query("select question,cutoff,payload from delivery_chat where project=? and account=? and id=?",
            (r,i)->new Saved(r.getString(1),Instant.parse(r.getString(2)),sync.decode(r.getString(3),new TypeReference<Answer>(){})),id,account,key)
            .stream().findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
    }
    @GetMapping("/conversations/{key}") Chat conversation(@PathVariable String id,@PathVariable String key,HttpServletRequest request) {
        String account=Accounts.current(request);
        var saved=saved(id,key,account);
        if(!saved.answer.citations().isEmpty()) {
            try {
                var docs=history.documents(id,account,saved.cutoff,null);
                var checked=history.answer(saved.question,docs);
                if(!saved.answer.equals(checked)) return restricted(key,saved);
            } catch(ResponseStatusException e) {return restricted(key,saved);}
        }
        return new Chat(key,saved.question,saved.answer.text(),citations(id,key,saved.answer.citations()));
    }
    private Chat restricted(String key,Saved saved) {return new Chat(key,saved.question,"这部分资料目前无权查看或依据已更新。",List.of());}
    @GetMapping("/conversations/{key}/evidence/{index}")
    Evidence evidence(@PathVariable String id,@PathVariable String key,@PathVariable int index,@RequestParam(defaultValue="false") boolean expand,HttpServletRequest request) {
        String account=Accounts.current(request);
        var saved=saved(id,key,account);
        var refs=saved.answer.citations();
        if(index<0 || index>=refs.size()) throw new ResponseStatusException(NOT_FOUND);
        var ref=refs.get(index);
        var docs=history.documents(id,account,saved.cutoff,ref.path());
        var document=docs.stream().filter(d->d.ref().equals(ref)).findFirst().orElseThrow(()->new ResponseStatusException(NOT_FOUND));
        return new Evidence(document,expand?history.documents(id,account,Instant.now(),ref.path()):List.of());
    }
}
