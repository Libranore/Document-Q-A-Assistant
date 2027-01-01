package local.workspace.delivery;

import jakarta.servlet.http.HttpServletRequest;
import java.time.*;
import java.util.*;
import java.util.function.Supplier;
import local.workspace.Manuals;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static local.workspace.delivery.ApprovalHistory.*;
import static org.springframework.http.HttpStatus.*;

@RestController
@ConditionalOnProperty(name="delivery.jdbc-url")
@RequestMapping("/api/projects/{id}")
class ProjectLibrary {
    record Folder(String name) {}
    record Upload(String filename,String text,String folder) {}
    record Share(UUID manual,int version,String folder) {}
    record Published(int number,String filename) {}
    record Entry(String id,String filename,String folder,int version,boolean sharedPersonal) {}
    final DeliveryDatabase data;
    private final PrivateProjects projects;
    private final Manuals personal;

    ProjectLibrary(DeliveryDatabase data,PrivateProjects projects,Manuals personal) {
        this.data=data; this.projects=projects; this.personal=personal;
    }
    @GetMapping("/folders")
    List<String> folders(@PathVariable String id,HttpServletRequest request) {
        var access=access(id,request);
        var rows=data.db.queryForList("select d.name from delivery_folder d where d.project=? "
            +SAME_MEMBERSHIP+" order by d.name",String.class,id,access.account(),access.revision());
        recheck(id,request,access);
        return rows;
    }
    @PostMapping("/folders")
    Folder createFolder(@PathVariable String id,@RequestBody Folder input,HttpServletRequest request) {
        var access=access(id,request);
        if(input.name==null || input.name.isBlank() || input.name.length()>120) throw new ResponseStatusException(BAD_REQUEST);
        return write(id,request,access,()->{
            try { data.db.update("insert into delivery_folder values(?,?)",id,input.name.strip()); }
            catch(DuplicateKeyException e) { throw new ResponseStatusException(CONFLICT); }
            return new Folder(input.name.strip());
        });
    }
    private String folder(String id,String folder) {
        if(folder==null || folder.isBlank()) return null;
        if(!data.db.queryForList("select name from delivery_folder where project=? and name=?",String.class,id,folder).contains(folder))
            throw new ResponseStatusException(NOT_FOUND);
        return folder;
    }
    private record Access(String account,Object login,String revision) {}
    private Access access(String id,HttpServletRequest request) {
        String account=Accounts.current(request);
        Object login=request.getSession(false).getAttribute("generation");
        String revision=projects.require(id,account).membershipRevision();
        String seen=request.getHeader("X-Membership-Revision");
        if(seen!=null && !seen.equals(revision)) throw new ResponseStatusException(CONFLICT);
        return new Access(account,login,revision);
    }
    private void recheck(String id,HttpServletRequest request,Access expected) {
        if(!expected.equals(access(id,request))) throw new ResponseStatusException(CONFLICT);
    }
    // Serialize with PrivateProjects.remove. A new invitation cannot authorize a pending write.
    private <T> T write(String id,HttpServletRequest request,Access expected,Supplier<T> action) {
        return data.tx.execute(tx->{
            data.db.queryForObject("select id from delivery_project where id=? for update",String.class,id);
            recheck(id,request,expected);
            T result=action.get();
            recheck(id,request,expected);
            return result;
        });
    }
    // A newly accepted invitation must not authorize a read begun under the old membership.
    private static final String SAME_MEMBERSHIP="""
        and exists (select 1 from delivery_member m
            left join delivery_membership_revision r on r.project=m.project and r.account=m.account
            where m.project=d.project and m.account=? and m.accepted=true and coalesce(r.revision,'initial')=?)
        """;
    @GetMapping("/documents")
    List<Entry> list(@PathVariable String id,HttpServletRequest request) {
        var access=access(id,request);
        var rows=data.db.query("""
            select d.id,v.filename,d.folder,v.number,d.personal_id from delivery_document d
            join delivery_document_version v on v.document=d.id where d.project=?
              and v.number=(select max(w.number) from delivery_document_version w where w.document=d.id)
            """+SAME_MEMBERSHIP+" order by d.folder,v.filename,d.id",
            (r,i)->new Entry(r.getString(1),r.getString(2),r.getString(3),r.getInt(4),r.getString(5)!=null),
            id,access.account(),access.revision());
        recheck(id,request,access);
        return rows;
    }
    // A shared manual can have gaps. Never infer other versions from its highest number.
    @GetMapping("/documents/{doc}/versions")
    List<Published> versions(@PathVariable String id,@PathVariable String doc,HttpServletRequest request) {
        var access=access(id,request);
        var rows=data.db.query("""
            select v.number,v.filename from delivery_document_version v
            join delivery_document d on d.id=v.document where d.project=? and d.id=?
            """+SAME_MEMBERSHIP+" order by v.number desc",
            (r,i)->new Published(r.getInt(1),r.getString(2)),id,doc,access.account(),access.revision());
        recheck(id,request,access);
        if(rows.isEmpty()) throw new ResponseStatusException(NOT_FOUND);
        return rows;
    }
    @PutMapping("/documents/{doc}/folder")
    Map<String,String> move(@PathVariable String id,@PathVariable String doc,@RequestBody Folder dest,HttpServletRequest request) {
        var access=access(id,request);
        return write(id,request,access,()->{
            if(data.db.update("update delivery_document set folder=? where project=? and id=?",folder(id,dest.name),id,doc)==0)
                throw new ResponseStatusException(NOT_FOUND);
            return Map.of("id",doc);
        });
    }
    @PostMapping({"/documents","/documents/{doc}/versions"})
    Entry upload(@PathVariable String id,@PathVariable(required=false) String doc,@RequestBody Upload input,HttpServletRequest request) {
        var access=access(id,request);
        if(input.filename==null || input.filename.length()>255 || !input.filename.toLowerCase(Locale.ROOT).matches(".+\\.(md|markdown)")
            || input.text==null || input.text.isBlank() || input.text.length()>5*1024*1024) throw new ResponseStatusException(BAD_REQUEST);
        return write(id,request,access,()->{
            String key=doc;
            if(key==null) {
                key=UUID.randomUUID().toString();
                data.db.update("insert into delivery_document(id,project,filename,folder) values(?,?,?,?)",key,id,input.filename,folder(id,input.folder));
            } else if(data.db.queryForList("select id from delivery_document where project=? and id=? and personal_id is null for update",String.class,id,key).isEmpty())
                throw new ResponseStatusException(NOT_FOUND);
            int number=data.db.queryForObject("select coalesce(max(number),0)+1 from delivery_document_version where document=?",Integer.class,key);
            return publish(key,input.filename,number,input.text,id);
        });
    }
    private Entry publish(String key,String filename,int number,String body,String project) {
        data.db.update("insert into delivery_document_version values(?,?,?,?,current_timestamp)",key,number,filename,body);
        return data.db.queryForObject("select folder,personal_id from delivery_document where project=? and id=?",
            (r,i)->new Entry(key,filename,r.getString(1),number,r.getString(2)!=null),project,key);
    }
    @PostMapping("/shares")
    Entry share(@PathVariable String id,@RequestBody Share input,HttpServletRequest request) {
        var access=access(id,request);
        if(input.manual==null) throw new ResponseStatusException(BAD_REQUEST);
        var manual=personal.get(input.manual);
        var version=manual.versions().stream().filter(v->v.number()==input.version).findFirst()
            .orElseThrow(()->new ResponseStatusException(NOT_FOUND));
        var body=personal.versionText(input.manual,input.version).text();
        return write(id,request,access,()->{
            var keys=data.db.queryForList("select id from delivery_document where personal_id=? and project=?",String.class,input.manual.toString(),id);
            String key=keys.isEmpty()?UUID.randomUUID().toString():keys.get(0);
            if(keys.isEmpty()) data.db.update("insert into delivery_document values(?,?,?,?,?)",key,id,folder(id,input.folder),version.filename(),input.manual.toString());
            var existing=data.db.queryForList("select number from delivery_document_version where document=? and number=?",Integer.class,key,input.version);
            if(!existing.isEmpty()) return new Entry(key,version.filename(),data.db.queryForObject("select folder from delivery_document where id=?",String.class,key),input.version,true);
            return publish(key,version.filename(),input.version,body,id);
        });
    }
    List<Document> readable(String project,Instant at,Reference pinned) {
        return readable(project,at,pinned,null);
    }
    private List<Document> readable(String project,Instant at,Reference pinned,Access access) {
        String query="""
            select d.id,v.filename,v.number,v.body,v.published from delivery_document d
            join delivery_document_version v on v.document=d.id where d.project=? and v.published<=?
            """;
        var args=new ArrayList<Object>(List.of(project,java.sql.Timestamp.from(at)));
        if(access!=null) {
            query+=SAME_MEMBERSHIP;
            args.add(access.account());
            args.add(access.revision());
        }
        if(pinned!=null) {query+=" and d.id=? and v.number=?";args.add(pinned.blob());args.add(pinned.sourceNumber());}
        else {query+=" and v.number=(select max(w.number) from delivery_document_version w where w.document=d.id and w.published<=?)";args.add(java.sql.Timestamp.from(at));}
        return data.db.query(query,(r,i)->{
            var ref=Reference.manual(SourceKind.SHARED,r.getString(1),r.getInt(3),r.getString(2),r.getTimestamp(5).toInstant());
            return new Document(ref,r.getString(4),List.of(),"/api/projects/"+project+"/documents/"+ref.blob()+"/versions/"+ref.sourceNumber(),"");
        },args.toArray());
    }
    List<Document> personal(String account,Instant at,Reference pinned) {
        String condition=pinned==null?
            " and v.version_number=(select max(w.version_number) from manual_version w where w.project_id=p.id and w.status='READY' and w.received_at<=?)":
            " and p.id=? and v.version_number=?";
        var args=new ArrayList<Object>(List.of(account,java.sql.Timestamp.from(at)));
        if(pinned==null) args.add(java.sql.Timestamp.from(at));
        else {args.add(UUID.fromString(pinned.blob()));args.add(pinned.sourceNumber());}
        return data.db.query("""
            select p.id,v.filename,v.version_number,v.source_text,v.received_at from project_manual p
            join manual_version v on v.project_id=p.id where p.owner=? and v.status='READY' and v.received_at<=?
            """+condition,(r,i)->{
                var ref=Reference.manual(SourceKind.PERSONAL,r.getString(1),r.getInt(3),r.getString(2),r.getTimestamp(5).toInstant());
                return new Document(ref,r.getString(4),List.of(),"/?manual="+ref.blob(), "");
            },args.toArray());
    }
    @GetMapping("/documents/{doc}/versions/{number}")
    Document version(@PathVariable String id,@PathVariable String doc,@PathVariable int number,HttpServletRequest request) {
        var access=access(id,request);
        var rows=readable(id,Instant.now(),Reference.manual(SourceKind.SHARED,doc,number,"",null),access);
        recheck(id,request,access);
        return rows.stream().findFirst()
            .orElseThrow(()->new ResponseStatusException(NOT_FOUND));
    }
}
