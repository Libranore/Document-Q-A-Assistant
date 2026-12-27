alter table delivery_document_version add column if not exists withdrawn boolean not null default false;

-- Keep each published version addressable, including gaps in personal shares.
-- No foreign key to the source: a withdrawal must outlive the original.
create table keyword_outbox (
    event_id varchar(80) primary key,
    project varchar(36) not null,
    document varchar(36) not null,
    version_number integer not null,
    generation bigint not null,
    occurred_at bigint not null,
    obsolete boolean not null default false,
    attempts integer not null default 0,
    retry_at bigint not null default 0,
    lease_id varchar(36),
    lease_until bigint not null default 0,
    sent_at bigint,
    received_at bigint,
    indexed_at bigint,
    work_attempts integer not null default 0,
    work_after bigint not null default 0,
    worker varchar(36),
    unique(document,version_number,generation)
);
create index keyword_pending on keyword_outbox(obsolete,received_at,retry_at,lease_until);

create table keyword_received (
    consumer_group varchar(255) not null,
    event_id varchar(80) not null,
    received_at bigint not null,
    primary key(consumer_group,event_id)
);

insert into keyword_outbox(event_id,project,document,version_number,generation,occurred_at)
select d.id || ':' || cast(v.number as varchar(12)) || ':1', d.project,d.id,v.number,1,cast(extract(epoch from v.published)*1000 as bigint)
from delivery_document d join delivery_document_version v on v.document=d.id;
