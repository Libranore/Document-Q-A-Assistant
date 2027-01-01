-- One database pointer chooses both search targets. Never switch ES and pgvector separately.
create table search_rollout (
    singleton integer primary key check (singleton=1),
    revision bigint not null,
    active_slot varchar(2) not null check (active_slot in ('v1','v2')),
    staged_slot varchar(2) check (staged_slot in ('v1','v2') and staged_slot<>active_slot),
    staged_space varchar(128),
    started_at bigint,
    activated_at bigint
);
insert into search_rollout(singleton,revision,active_slot) values(1,0,'v1');

create table search_receipt (
    revision bigint not null,
    event_id varchar(80) not null references keyword_outbox(event_id),
    removed boolean not null,
    vector_digest varchar(32),
    primary key(revision,event_id)
);
