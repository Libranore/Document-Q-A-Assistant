-- Old traces have no recorded owner. Only a surviving, owned source can attribute them.
alter table model_trace add column if not exists owner_digest varchar(64);
create index if not exists trace_by_owner on model_trace(owner_digest,recorded);
