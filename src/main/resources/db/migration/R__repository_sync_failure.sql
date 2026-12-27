alter table delivery_repository_sync add column if not exists sync_failed boolean default false not null;
