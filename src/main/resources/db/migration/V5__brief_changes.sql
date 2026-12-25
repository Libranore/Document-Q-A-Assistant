-- A read timestamp alone cannot distinguish concurrent transactions committed out of order.
create table workbench_brief_seen (
  account varchar(64) not null, period varchar(12) not null,
  event_key varchar(128) not null, occurred timestamp with time zone not null,
  primary key(account,period,event_key)
);

create table workbench_duty_event (
  task varchar(36) references delivery_task(id) on delete cascade,
  plan_version integer not null, assignee varchar(64) not null,
  occurred timestamp with time zone not null, action varchar(32) not null, primary key(task,plan_version)
);
create index workbench_duty_assignee on workbench_duty_event(assignee,occurred);
