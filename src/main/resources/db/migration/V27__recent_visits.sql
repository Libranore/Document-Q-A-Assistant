-- Locators only. Resolve display names and permission against the original at read time.
create table if not exists workbench_recent (
    account varchar(64) not null references delivery_account,
    space_id varchar(36) not null,
    membership varchar(36) not null,
    kind varchar(16) not null,
    source_id varchar(36) not null,
    source_version integer not null,
    filtered boolean not null,
    scroll_top integer not null,
    visited timestamp with time zone not null default current_timestamp,
    visit_id uuid not null unique,
    primary key (account,space_id,kind,source_id)
);
