package local.workspace.delivery;

import java.nio.file.*;
import java.time.Duration;
import org.springframework.aop.AfterReturningAdvice;
import org.springframework.aop.framework.ProxyFactory;
import org.springframework.beans.factory.config.BeanPostProcessor;
import org.springframework.stereotype.Component;
import org.springframework.web.context.request.*;

// Installed only in a test copy of the packaged application. No locks are held while
// the owner removes the member, publishes the next version and optionally re-invites.
@Component
public class VersionBarrier implements BeanPostProcessor {
    @Override public Object postProcessAfterInitialization(Object bean,String name) {
        if(!(bean instanceof PrivateProjects)) return bean;
        var proxy=new ProxyFactory(bean);
        proxy.addAdvice((AfterReturningAdvice)(result,method,args,target)->{
            if(!method.getName().equals("require")) return;
            if(!(RequestContextHolder.getRequestAttributes() instanceof ServletRequestAttributes context)) return;
            var request=context.getRequest();
            if(request.getAttribute("paused")!=null) return;
            String step=request.getHeader("X-Test-Barrier");
            if(step==null || !step.matches("(removed|rejoined)-(versions|documents|body|folders|upload|share|move|create)")) return;
            request.setAttribute("paused",true);
            var dir=Path.of(System.getenv("VERSION_BARRIER"));
            Files.createFile(dir.resolve(step+".ready"));
            long start=System.nanoTime();
            while(!Files.exists(dir.resolve(step+".release"))) {
                if(System.nanoTime()-start>Duration.ofSeconds(15).toNanos()) throw new IllegalStateException("Barrier timeout");
                Thread.sleep(10);
            }
        });
        return proxy.getProxy();
    }
}
