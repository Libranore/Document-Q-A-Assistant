-- One activation event per batch. The job row also holds its transactional outbox.
alter table delivery_repository add column batch_revision bigint not null default 0;

create table work_batch (
    job_id varchar(36) primary key,
    account varchar(64) not null references delivery_account(account),
    kind varchar(16) not null,
    requested_at bigint not null,
    active_scope varchar(144),
    project varchar(36),
    instance text,
    connection_id varchar(36),
    grant_revision bigint,
    unique(account,active_scope),
    event_id varchar(36) not null unique,
    attempts integer not null default 0,
    retry_at bigint not null default 0,
    send_id varchar(36),
    send_until bigint not null default 0,
    sent_at bigint,
    execution_id varchar(36),
    lease_until bigint not null default 0,
    state varchar(16) not null default 'pending'
);
create index batch_due on work_batch(state,retry_at,send_until);
create index batch_history on work_batch(account,requested_at);

create table work_batch_received (
    consumer_group varchar(128) not null,
    event_id varchar(36) not null references work_batch(event_id),
    received_at bigint not null,
    primary key(consumer_group,event_id)
);

create table work_batch_item (
    job_id varchar(36) not null references work_batch(job_id),
    target varchar(36) not null,
    association bigint,
    state varchar(16) not null default 'queued',
    step varchar(100) not null default '',
    last_success varchar(64),
    primary key(job_id,target)
);
