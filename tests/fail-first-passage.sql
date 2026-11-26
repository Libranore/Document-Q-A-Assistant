-- Reject the marked passage once, after the preceding passage has been inserted.
-- Sequence values survive rollback so the next indexing attempt can succeed.
create sequence fault_attempt start with 1;
alter table passage add constraint simulate_interrupted_write check (
    case when body like 'RETRY-FIXTURE %'
         then next value for fault_attempt > 1 else true end
);
