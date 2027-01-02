create table if not exists workbench_personal_todo (
    id varchar(36) primary key,
    account varchar(64) not null references delivery_account(account),
    project varchar(36) references delivery_project(id) on delete set null,
    title varchar(200) not null,
    note varchar(1000) not null,
    due_at varchar(64),
    closed boolean not null default false,
    revision integer not null default 1,
    changed_at varchar(40) not null
);
create index if not exists personal_todos_owner on workbench_personal_todo(account,project);
