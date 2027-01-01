-- The original outboxes remain the sole source of payloads. No user data in diagnostics.
create table event_delivery_stats (
    event_id varchar(80) primary key,
    receipts bigint not null default 0,
    failures bigint not null default 0,
    exhausted boolean not null default false,
    consumer_group varchar(255)
);
create table event_replay_audit (
    audit_id varchar(36) primary key,
    event_id varchar(80) not null,
    trace_id varchar(80) not null,
    decided_at bigint not null,
    outcome varchar(16) not null
);
create index event_audit_history on event_replay_audit(event_id,decided_at);

create view event_operations as
select event_id, 'WorkbenchNotice' as event_type, event_id as trace_id, cast(null as varchar(36)) as job_id,
    occurred_at, sent_at, received_at, attempts, lease_until as sending_until,
    cast(null as varchar(24)) as job_state, cast(0 as bigint) as running_until, received_at as visible_at,
    0 as work_retries
from workbench_notice
union all
select event_id, 'GitLabDutyChanged', event_id, null, occurred_at, sent_at, received_at, attempts, lease_until,
    null, 0, received_at, 0 from gitlab_todo_outbox
union all
select o.event_id, o.event_type, o.trace_id, j.job_id, o.occurred_at, o.sent_at,
    (select min(r.received_at) from brief_received r where r.event_id=o.event_id),
    o.attempts, o.lease_until, j.state, j.lease_until, j.analyzed_at,
    greatest(0,j.attempts-1) from brief_outbox o join brief_job j on j.job_id=o.job_id
union all
select event_id, 'BatchRequested', job_id, job_id, requested_at, sent_at,
    (select min(r.received_at) from work_batch_received r where r.event_id=b.event_id),
    attempts, send_until, state, lease_until,
    (select min(r.received_at) from work_batch_received r where r.event_id=b.event_id), b.retry_count
from work_batch b
union all
select event_id, 'KeywordChanged', event_id, null, occurred_at, sent_at, received_at, attempts, lease_until,
    case when obsolete then 'obsolete' when indexed_at is not null then 'complete'
         when worker is not null then 'running' when work_attempts>=8 then 'dead'
         when received_at is not null then 'ready' end, work_after, indexed_at, greatest(0,work_attempts-1)
from keyword_outbox;
