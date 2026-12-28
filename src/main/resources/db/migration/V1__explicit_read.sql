-- The existing schema owns viewed_revision. No old revision establishes an explicit read.
alter table delivery_task add column if not exists viewed_by varchar(64);
alter table delivery_task add column if not exists viewed_at varchar(64);
alter table delivery_task add column if not exists responsibility_version integer default 0 not null;
update delivery_task set viewed_revision=null
where completed=false and draft_version is null and cancellation_reason is null and viewed_revision is not null;
