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
