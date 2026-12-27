package local.workspace;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.util.ArrayList;
import java.util.Map;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.core.env.MapPropertySource;

public class ManualPolicyExamples {
    public static void main(String[] args) {
        String url="http://127.0.0.1:25738/model";
        String approved="How many retries?";
        try(var context=new AnnotationConfigApplicationContext()) {
            context.getEnvironment().getPropertySources().addFirst(new MapPropertySource("fixtures",Map.of(
                "manual.model.url",url,"manual.model.key","fixture-only","manual.model.name","local",
                "manual.model.grants",url+"|local|personal|manual|1",
                "manual.model.reviewed-questions",ModelPolicy.digest(approved),
                "delivery.redis-url","redis://127.0.0.1:"+args[0])));
            context.registerBean(ObjectMapper.class, () -> new ObjectMapper());
            context.register(ModelPolicy.class);
            context.refresh();
            var policy=context.getBean(ModelPolicy.class);
            var input=context.getBean(ObjectMapper.class).createObjectNode().put("question",approved);
            input.putArray("passages").addObject().put("text","Retry at most three times.");
            input.putArray("history");
            try(var lease=policy.authorize("personal","manual","instructions",input,true)) {
                if(!lease.content.contains(approved)) throw new AssertionError("reviewed question lost");
            }
            var cases=new java.util.LinkedHashMap<String,ObjectNode>();
            cases.put("unfenced code",input.deepCopy().put("question","if retries < 3:\n    retries += 1"));
            cases.put("unreviewed",input.deepCopy().put("question",approved+" "));
            cases.put("missing question",input.deepCopy().without("question"));
            cases.put("missing history",input.deepCopy().without("history"));
            cases.put("wrong history type",input.deepCopy().put("history",""));
            cases.put("nonempty history",input.deepCopy());
            cases.get("nonempty history").withArray("history").addObject().put("question","echo retry");
            cases.put("extra input",input.deepCopy().put("extra","echo retry"));
            var leaked=new ArrayList<String>();
            cases.forEach((name,actual)->{
                // The boolean only vouches for the source manuals.
                try(var lease=policy.authorize("personal","manual","instructions",actual,true)) {
                    leaked.add(name);
                } catch(ModelPolicy.Denied denied) {
                    if(!"policy".equals(denied.getMessage())) throw denied;
                }
            });
            if(!leaked.isEmpty()) throw new AssertionError("unexpected permission: "+leaked);
            System.out.println("rejected "+cases.size()+" unreviewed payloads");
        }
    }
}
