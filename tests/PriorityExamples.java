package local.workspace.delivery;

import java.time.*;

public class PriorityExamples {
    public static void main(String[] args) {
        var now=Instant.parse("2026-12-24T16:00:00Z");
        var zone=ZoneId.of("Asia/Shanghai");
        for(var example:new String[][]{
            {"","failure","P0"}, {"2026-12-28","conflict","P0"},
            {"2026-12-25","blocked","P0"}, {"2026-12-24","blocked","P0"},
            {"2026-12-25","duty","P1"}, {"2026-12-24","duty","P1"},
            {"","confirm","P1"}, {"","review","P1"}, {"","blocked","P2"},
            {"2026-12-26","personal","P2"}, {"","personal","P3"}
        }) {
            var result=TodoPriority.rank(example[0],example[1],false,now,zone);
            if(!result.level().equals(example[2])) throw new AssertionError(example[1]+result);
        }
        for(var due:new String[]{"2026-12-25","2026-12-24T16:00:00Z","","2026-12-24"}) {
            var rank=TodoPriority.rank(due,"duty",false,now,zone);
            if(rank.overdue()!=due.equals("2026-12-24")) throw new AssertionError(due);
        }
        if(!TodoPriority.rank("2026-12-24T16:00:00Z","duty",false,now.plusMillis(1),zone).overdue())
            throw new AssertionError("precise deadline");
    }
}
