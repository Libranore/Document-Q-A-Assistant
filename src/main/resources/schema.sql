create table if not exists manual (
    id uuid primary key,
    filename varchar not null,
    source_text clob not null,
    status varchar not null,
    received_at timestamp default current_timestamp not null
);
create table if not exists passage (
    manual_id uuid references manual(id),
    position int not null,
    body clob not null,
    primary key (manual_id, position)
);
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
