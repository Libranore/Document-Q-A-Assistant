package local.workspace.delivery;

import java.time.*;

record TodoPriority(String level,String reason,Instant deadline,boolean today,boolean overdue) {
    static TodoPriority rank(String due,String action,boolean closed,Instant now,ZoneId zone) {
        Instant end=null;
        if(due!=null && !due.isBlank()) {
            end=due.length()==10 ? LocalDate.parse(due).plusDays(1).atStartOfDay(zone).toInstant().minusNanos(1)
                : OffsetDateTime.parse(due).toInstant();
        }
        boolean today=end!=null && end.atZone(zone).toLocalDate().equals(now.atZone(zone).toLocalDate());
        boolean overdue=!closed && end!=null && now.isAfter(end);
        String level,reason;
        if(!closed && ("failure".equals(action) || "conflict".equals(action))) {
            level="P0";
            reason="failure".equals(action)?"交付测试失败":"交付证据冲突";
        } else if(!closed && (today || overdue) && "blocked".equals(action)) {
            level="P0"; reason="已到期，交付仍受阻";
        } else if(!closed && (today || overdue || "confirm".equals(action) || "review".equals(action))) {
            level="P1";
            reason=overdue?"已逾期":today?"今天到期":"review".equals(action)?"已请求审阅":"待本人正式确认";
        } else if(end!=null || !"personal".equals(action)) {
            level="P2"; reason=closed?"历史职责":end==null?"明确职责":"未来到期";
        } else {
            level="P3"; reason="无时限个人计划";
        }
        return new TodoPriority(level,reason,end,today,overdue);
    }
}
