package local.workspace.delivery;

import org.apache.ibatis.annotations.*;

@Mapper
interface PersonalTodoMapper {
    @Insert("""
        insert into workbench_personal_todo(id,account,project,title,note,due_at,changed_at)
        values(#{id},#{account},#{draft.project},#{draft.title},#{draft.note},#{draft.due},#{at})
        """)
    void create(@Param("id") String id,@Param("account") String account,
                @Param("draft") PersonalTodos.Draft draft,@Param("at") String at);

    @Update("""
        update workbench_personal_todo set title=#{draft.title},note=#{draft.note},project=#{draft.project},
            due_at=#{draft.due},closed=#{closed},changed_at=#{at},revision=revision+1
        where id=#{id} and account=#{account} and revision=#{version} and not closed
        """)
    int update(@Param("id") String id,@Param("account") String account,@Param("version") int version,
               @Param("draft") PersonalTodos.Draft draft,@Param("closed") boolean closed,@Param("at") String at);
}
