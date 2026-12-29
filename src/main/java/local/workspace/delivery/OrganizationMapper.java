package local.workspace.delivery;

import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Update;

@Mapper
interface OrganizationMapper {
    @Insert("""
        insert into conversation_organization(root,title,favorite,revision)
        values(#{root},#{title},#{favorite},#{revision})
        """)
    void create(ConversationOrganization item);

    @Update("""
        update conversation_organization set title=#{title},favorite=#{favorite},revision=#{revision}
        where root=#{root} and revision=#{revision}-1
        """)
    int update(ConversationOrganization item);
}
