package local.workspace.delivery;

import java.sql.Timestamp;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Update;

// MyBatis-Plus binds both statements to the same Spring transaction as the JDBC event receipts.
@Mapper
interface VisitMapper {
    @Insert("""
        insert into workbench_visit(account,space_id,period,seen_at)
        values(#{account},#{space},#{period},#{at}) on conflict do nothing
        """)
    void create(@Param("account") String account, @Param("space") String space,
                @Param("period") String period, @Param("at") Timestamp at);

    @Update("""
        update workbench_visit set seen_at=#{at}
        where account=#{account} and space_id=#{space} and period=#{period} and seen_at < #{at}
        """)
    void advance(@Param("account") String account, @Param("space") String space,
                 @Param("period") String period, @Param("at") Timestamp at);
}
