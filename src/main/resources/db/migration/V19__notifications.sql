-- A recipient event is also its outbox entry. Only the receipt flag makes it visible.
create table if not exists workbench_notice (
    event_id varchar(36) primary key,
    project varchar(36) not null,
    account varchar(64) not null,
    source_id varchar(36) not null,
    kind varchar(16) not null,
    action varchar(24) not null,
    business_key varchar(128) not null,
    access_key varchar(64),
    source_ids text,
    occurred_at bigint not null,
    sent_at bigint, received_at bigint, read_at bigint,
    attempts integer not null default 0,
    retry_at bigint not null default 0, lease_until bigint not null default 0,
    unique(account,project,source_id,kind,business_key),
    foreign key(project,account) references delivery_member(project,account) on delete cascade
);
create index if not exists notice_inbox on workbench_notice(account,occurred_at,event_id);
create index if not exists notice_pending on workbench_notice(received_at,retry_at,lease_until);
create table if not exists notice_received (
    consumer_group varchar(255) not null,
    event_id varchar(36) references workbench_notice(event_id) on delete cascade,
    primary key(consumer_group,event_id)
);
