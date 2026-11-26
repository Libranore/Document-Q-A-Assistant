package local.workspace;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DataAccessException;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.transaction.TransactionException;
import org.springframework.stereotype.Component;

@Component
class ManualIndexer {
    private static final Logger log = LoggerFactory.getLogger(ManualIndexer.class);
    private final Manuals manuals;

    ManualIndexer(Manuals manuals) {
        this.manuals = manuals;
    }

    @Scheduled(fixedDelay = 1200)
    void process() {
        var processing = manuals.processing();
        manuals.beginReceived();
        for (var id : processing) {
            try {
                manuals.index(id);
            } catch (DataAccessException | TransactionException failure) {
                log.warn("Could not index manual {}", id, failure);
                manuals.markProcessingFailed(id);
            }
        }
    }
}
