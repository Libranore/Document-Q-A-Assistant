create table if not exists workbench_follow (
    project varchar(36) not null,
    account varchar(64) not null,
    kind varchar(16) not null,
    source_id varchar(36) not null,
    primary key (account,project,kind,source_id),
    foreign key (project,account) references delivery_member(project,account) on delete cascade
);
create index if not exists follow_audience on workbench_follow(project,kind,source_id);
alter table workbench_notice add column if not exists snoozed_until bigint;
alter table workbench_gitlab_source add column if not exists issue_title text;
