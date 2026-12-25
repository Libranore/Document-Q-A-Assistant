create table if not exists delivery_duty (
  task varchar(36) primary key references delivery_task(id) on delete cascade,
  assignee varchar(64), due_at varchar(64), plan_version integer not null default 0
);

-- Local work derived from a fully visible check. Never store report text or repository names.
create table if not exists delivery_duty_cycle (
  task varchar(36) references delivery_task(id) on delete cascade,
  cycle integer not null, fingerprint varchar(64) not null, checked_by varchar(64) not null,
  owner_account varchar(64) not null, assignee varchar(64), due_at varchar(64),
  action varchar(16) not null, evidence_needed boolean not null, resolved boolean not null,
  checked_at varchar(40) not null, source_ids text not null, access_key varchar(64) not null,
  primary key(task,cycle)
);
