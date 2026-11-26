package local.workspace;

import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
class ManualIndexer {
    private final Manuals manuals;

    ManualIndexer(Manuals manuals) {
        this.manuals = manuals;
    }

    @Scheduled(fixedDelay = 1200)
    void process() {
        var processing = manuals.processing();
        manuals.beginReceived();
        for (var id : processing) {
            manuals.index(id);
        }
    }
}
