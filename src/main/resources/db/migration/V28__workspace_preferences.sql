alter table delivery_account add column if not exists workbench_theme varchar(8) not null default '跟随系统';

create table if not exists workbench_favorite (
    account varchar(64) not null,
    project varchar(36) not null,
    primary key (account, project),
    foreign key (project, account) references delivery_member(project, account) on delete cascade
);

create table if not exists workbench_fold (
    account varchar(64) references delivery_account(account) on delete cascade,
    section varchar(16) not null,
    primary key (account, section)
);

create table if not exists workbench_pin (
    account varchar(64) references delivery_account(account) on delete cascade,
    item_key varchar(96) not null,
    primary key (account, item_key)
);
