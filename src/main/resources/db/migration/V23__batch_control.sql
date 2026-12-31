alter table work_batch add column control_revision integer not null default 1;
alter table work_batch add column retry_count integer not null default 0;
alter table work_batch add column resume_after bigint not null default 0;
alter table work_batch_item add column retryable boolean not null default false;
