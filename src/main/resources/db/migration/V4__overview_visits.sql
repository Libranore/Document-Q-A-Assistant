create table if not exists workbench_visit (
  account varchar(64) not null, space_id varchar(36) not null, period varchar(12) not null,
  seen_at timestamp with time zone not null, primary key(account,space_id,period)
);
