-- Fail the first marked passage per version, remembering the attempt across rollback.
create alias allow_test_write as
'boolean allowWrite(java.util.UUID versionId, boolean slow) throws InterruptedException {
    if (!interrupted.add(versionId)) return true;
    // Keep the marked version processing while the browser reloads and asks its first question.
    if (slow) Thread.sleep(1500);
    return false;
}
private static final java.util.Set<java.util.UUID> interrupted =
    java.util.concurrent.ConcurrentHashMap.newKeySet();';
alter table passage add constraint simulate_interrupted_write check (
    case when body like 'RETRY-FIXTURE %' then allow_test_write(version_id, body like 'RETRY-FIXTURE SLOW %') else true end
);
