package local.workspace.delivery;

import org.apache.ibatis.annotations.*;

@Mapper
interface SemanticMapper {
    @Insert("""
        insert into semantic_build(space_id,event_id,body_digest,complete)
        values(#{space},#{event},#{digest},#{complete}) on conflict do nothing
        """)
    int begin(@Param("space") String space,@Param("event") String event,
              @Param("digest") String digest,@Param("complete") boolean complete);

    @Insert("""
        insert into semantic_chunk(space_id,event_id,begin_at,end_at,embedding)
        values(#{space},#{event},#{start},#{end},cast(#{vector} as vector))
        """)
    void insert(@Param("space") String space,@Param("event") String event,@Param("start") int start,
                @Param("end") int end,@Param("vector") String vector);
}
