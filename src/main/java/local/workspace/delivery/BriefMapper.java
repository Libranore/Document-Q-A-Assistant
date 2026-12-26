package local.workspace.delivery;

import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

// Bound to the same DataSource and Spring transaction as the JDBC job and target.
@Mapper
interface BriefMapper {
    @Insert("""
        insert into brief_outbox(event_id,event_type,contract,job_id,occurred_at,trace_id)
        values(#{event},'BriefRequested',1,#{job},#{now},#{job})
        """)
    void enqueue(@Param("event") String event,@Param("job") String job,@Param("now") long now);
}
