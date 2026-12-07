package local.workspace.delivery;

import jakarta.servlet.http.HttpServletResponse;
import java.util.UUID;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@Component
class DeliveryRuns {
    private static final org.slf4j.Logger log=LoggerFactory.getLogger(DeliveryRuns.class);
    private final Semaphore slots;
    private final long waitMs;

    DeliveryRuns(@Value("${delivery.task-concurrency:4}") int concurrency,
                 @Value("${delivery.task-queue-wait-ms:2000}") long waitMs) {
        if(concurrency<1 || waitMs<0) throw new IllegalArgumentException("Invalid delivery task queue limits");
        slots=new Semaphore(concurrency,true);
        this.waitMs=waitMs;
    }
    static String id() {return MDC.get("deliveryRun");}
    static long elapsed(long start) {return TimeUnit.NANOSECONDS.toMillis(System.nanoTime()-start);}

    // Only fixed protocol labels and numeric measurements belong in operational logs.
    static void event(String step,String outcome,long ms,int attempt,long tokens) {
        if(id()==null) return;
        var line="delivery_run={} step={} outcome={} ms={} attempt={} tokens={}";
        if(outcome.equals("ok") || outcome.equals("start"))
            log.info(line,id(),step,outcome,ms,attempt,tokens);
        else log.warn(line,id(),step,outcome,ms,attempt,tokens);
    }
    static <T> T measure(String step,Supplier<T> work) {
        long start=System.nanoTime();
        event(step,"start",0,1,-1);
        try {
            T value=work.get();
            event(step,"ok",elapsed(start),1,-1);
            return value;
        } catch(RuntimeException ex) {
            event(step,"failed",elapsed(start),1,-1);
            throw ex;
        }
    }
    <T> T execute(String operation,HttpServletResponse response,Supplier<T> work) {
        String run=UUID.randomUUID().toString();
        if(response!=null) response.setHeader("X-Delivery-Run",run);
        try(var context=MDC.putCloseable("deliveryRun",run)) {
            return measure(operation,()->{
                long queued=System.nanoTime();
                if(slots.availablePermits()==0) event("queue","backlog",0,1,-1);
                try {
                    if(!slots.tryAcquire(waitMs,TimeUnit.MILLISECONDS)) {
                        event("queue","busy",elapsed(queued),1,-1);
                        if(response!=null) response.setHeader("Retry-After","2");
                        throw new ResponseStatusException(TOO_MANY_REQUESTS);
                    }
                } catch(InterruptedException ex) {
                    Thread.currentThread().interrupt();
                    throw new ResponseStatusException(SERVICE_UNAVAILABLE);
                }
                try {
                    event("queue","ok",elapsed(queued),1,-1);
                    return work.get();
                } finally {slots.release();}
            });
        }
    }
}
