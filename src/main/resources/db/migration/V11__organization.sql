-- Only the multi-user workbench runs Flyway. Existing questions and events remain untouched.
alter table conversation add column if not exists custom_title varchar(120);
alter table conversation add column if not exists favorite boolean default false not null;
alter table conversation add column if not exists organization_revision integer default 0 not null;

-- Project turns form a tree. A single metadata row belongs to its first turn.
create table if not exists conversation_organization (
    root varchar(36) primary key references delivery_chat(id) on delete cascade,
    title varchar(120), favorite boolean not null, revision integer not null
);
