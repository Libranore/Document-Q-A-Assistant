-- Personal analysis has its own lifecycle. Neither a visit nor a formal reading can enqueue a job.
create table brief_job (
    job_id varchar(36) primary key,
    account varchar(64) not null references delivery_account(account),
    period varchar(8) not null,
    generation bigint not null,
    facts_revision varchar(64) not null,
    access_revision varchar(64) not null,
    policy_revision varchar(64) not null,
    state varchar(16) not null,
    requested_at bigint not null,
    expires_at bigint not null,
    cancelled boolean not null default false,
    attempts integer not null default 0,
    retry_at bigint not null default 0,
    execution_id varchar(36),
    lease_until bigint not null default 0,
    result_text text,
    analyzed_at bigint,
    unique(account,period,generation)
);
create index brief_ready on brief_job(state,retry_at,lease_until);

create table brief_target (
    account varchar(64) not null,
    period varchar(8) not null,
    generation bigint not null default 0,
    job_id varchar(36) references brief_job(job_id),
    primary key(account,period)
);

create table brief_outbox (
    event_id varchar(36) primary key,
    event_type varchar(32) not null,
    contract integer not null,
    job_id varchar(36) not null unique references brief_job(job_id),
    occurred_at bigint not null,
    trace_id varchar(36) not null,
    attempts integer not null default 0,
    retry_at bigint not null default 0,
    lease_id varchar(36),
    lease_until bigint not null default 0,
    sent_at bigint
);
create index brief_pending on brief_outbox(sent_at,retry_at,lease_until);

create table brief_received (
    consumer_group varchar(128) not null,
    event_id varchar(36) not null references brief_outbox(event_id),
    received_at bigint not null,
    primary key(consumer_group,event_id)
);
