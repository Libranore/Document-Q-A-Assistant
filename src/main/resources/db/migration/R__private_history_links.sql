-- A reference is not a follow-up. Never copy the source question, evidence or answer.
create table if not exists project_history_link (
    root_id varchar(36) primary key references delivery_chat(id) on delete cascade,
    source_id varchar(36) not null references delivery_chat(id) on delete cascade
);
create index if not exists project_history_source on project_history_link(source_id);

-- Personal conversations reserve deleted UUIDs. Both turn anchors disappear on deletion.
create table if not exists personal_history_link (
    root_turn uuid primary key references conversation_turn(id) on delete cascade,
    source_turn uuid not null references conversation_turn(id) on delete cascade
);
create index if not exists personal_history_source on personal_history_link(source_turn);

-- Opaque per-link preconditions also distinguish unlinking and relinking the same source.
alter table project_history_link add column if not exists link_version uuid default gen_random_uuid() not null;
alter table personal_history_link add column if not exists link_version uuid default gen_random_uuid() not null;
