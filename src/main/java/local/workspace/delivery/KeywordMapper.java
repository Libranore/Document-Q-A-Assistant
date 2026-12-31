package local.workspace.delivery;

import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
interface KeywordMapper {
    @Insert("""
        insert into keyword_outbox(event_id,project,document,version_number,generation,occurred_at)
        values(#{event},#{project},#{document},#{version},#{generation},#{now})
        """)
    void enqueue(@Param("event") String event,@Param("project") String project,@Param("document") String document,
                 @Param("version") int version,@Param("generation") long generation,@Param("now") long now);

    @Insert("""
        insert into keyword_received(consumer_group,event_id,received_at)
        values(#{group},#{event},#{now}) on conflict do nothing
        """)
    int accept(@Param("group") String group,@Param("event") String event,@Param("now") long now);
}
