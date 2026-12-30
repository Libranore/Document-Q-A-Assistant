-- Each original manual becomes version 1 with its existing ID and passage positions.
alter table if exists manual rename to manual_version;
create table if not exists project_manual (
    id uuid primary key,
    filename varchar not null,
    received_at timestamp default current_timestamp not null
);
create table if not exists manual_version (
    id uuid primary key,
    filename varchar not null,
    source_text clob not null,
    status varchar not null,
    received_at timestamp default current_timestamp not null
);
alter table manual_version add column if not exists project_id uuid references project_manual(id);
alter table manual_version add column if not exists version_number int;
alter table manual_version add column if not exists archived boolean default false not null;
insert into project_manual(id, filename, received_at)
    select id, filename, received_at from manual_version v
    where project_id is null and not exists (select 1 from project_manual p where p.id = v.id);
update manual_version set project_id = id, version_number = 1 where project_id is null;
alter table manual_version alter column project_id set not null;
alter table manual_version alter column version_number set not null;
create unique index if not exists manual_version_order on manual_version(project_id, version_number);
create table if not exists passage (
    version_id uuid references manual_version(id),
    position int not null,
    body clob not null,
    primary key (version_id, position)
);
alter table passage alter column if exists manual_id rename to version_id;
create table if not exists conversation (
    id uuid primary key,
    busy boolean default false not null
);
create table if not exists conversation_turn (
    id uuid primary key,
    conversation_id uuid references conversation(id) not null,
    turn_order bigint generated always as identity,
    question varchar not null,
    events clob not null,
    status varchar not null
);

alter table project_manual add column if not exists owner varchar(64) default '' not null;
alter table conversation add column if not exists owner varchar(64) default '' not null;

create table if not exists model_trace (
    turn_id varchar(36) not null,
    recorded varchar(40) not null,
    payload text not null
);
create index if not exists model_trace_by_turn on model_trace(turn_id,recorded);
