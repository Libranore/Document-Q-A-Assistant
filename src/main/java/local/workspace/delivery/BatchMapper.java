package local.workspace.delivery;

import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
interface BatchMapper {
    @Insert("""
        insert into work_batch(job_id,account,kind,requested_at,active_scope,event_id,project,instance,connection_id,grant_revision)
        values(#{id},#{account},#{kind},#{now},#{scope},#{event},#{project},#{instance},#{connection},#{revision})
        """)
    void enqueue(@Param("id") String id,@Param("account") String account,
                 @Param("now") long now,@Param("event") String event,
                 @Param("kind") String kind,@Param("scope") String scope,@Param("project") String project,
                 @Param("instance") String instance,@Param("connection") String connection,@Param("revision") Long revision);
}
