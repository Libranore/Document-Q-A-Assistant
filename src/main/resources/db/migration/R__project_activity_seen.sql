create table if not exists workbench_project_seen (
  account varchar(64) not null, space_id varchar(36) not null, period varchar(12) not null,
  event_key varchar(128) not null, occurred timestamp with time zone not null,
  primary key(account,space_id,period,event_key)
);
