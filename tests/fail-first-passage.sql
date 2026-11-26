-- Fail the first marked passage per manual, remembering the attempt across rollback.
create alias allow_test_write as
'boolean allowWrite(java.util.UUID manualId) {
    return !interrupted.add(manualId);
}
private static final java.util.Set<java.util.UUID> interrupted =
    java.util.concurrent.ConcurrentHashMap.newKeySet();';
alter table passage add constraint simulate_interrupted_write check (
    case when body like 'RETRY-FIXTURE %' then allow_test_write(manual_id) else true end
);
