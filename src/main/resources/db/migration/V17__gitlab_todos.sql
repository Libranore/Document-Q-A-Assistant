create table if not exists workbench_gitlab_source (
    source_id varchar(36) primary key,
    project varchar(36) not null, account varchar(64) not null,
    instance text not null, repository_id bigint not null, user_id bigint not null,
    kind varchar(8) not null, iid integer not null, role varchar(12) not null,
    updated_at varchar(40), known boolean not null default false,
    unique(account,project,instance,repository_id,user_id,kind,iid,role),
    foreign key(project,account,instance,repository_id)
      references delivery_repository_sync(project,account,instance,repository_id) on delete cascade
);

create table if not exists workbench_gitlab_cycle (
    source_id varchar(36) references workbench_gitlab_source(source_id) on delete cascade,
    cycle integer not null, title text not null, due_at varchar(10),
    updated_at varchar(40) not null, closed boolean not null,
    event_id varchar(36) not null unique, published boolean not null default false,
    primary key(source_id,cycle)
);

create table if not exists gitlab_todo_outbox (
    event_id varchar(36) primary key, source_id varchar(36) not null, cycle integer not null,
    occurred_at bigint not null, sent_at bigint, received_at bigint,
    attempts integer not null default 0, retry_at bigint not null default 0, lease_until bigint not null default 0,
    foreign key(source_id,cycle) references workbench_gitlab_cycle(source_id,cycle) on delete cascade
);
create index if not exists gitlab_todo_pending on gitlab_todo_outbox(received_at,retry_at,lease_until);
create table if not exists gitlab_todo_received (
    consumer_group varchar(255) not null,
    event_id varchar(36) references gitlab_todo_outbox(event_id) on delete cascade,
    primary key(consumer_group,event_id)
);

create table if not exists workbench_issue_change (
    project varchar(36) not null, instance text not null, repository_id bigint not null,
    iid integer not null, revision varchar(36) not null,
    primary key(project,instance,repository_id,iid),
    foreign key(project,instance,repository_id) references delivery_repository(project,instance,repository_id) on delete cascade
);
