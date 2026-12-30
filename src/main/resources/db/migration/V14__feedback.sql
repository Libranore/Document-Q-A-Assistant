-- Private receipts are independent of the retrieval corpus and the diagnostic log.
create table if not exists answer_feedback (
    id varchar(36) primary key,
    owner_digest varchar(64) not null,
    project varchar(36),
    conversation_id varchar(36) not null,
    turn_id varchar(36) not null,
    trace_recorded varchar(40) not null,
    trace_digest varchar(64) not null,
    vote varchar(4) not null check (vote in ('up','down')),
    category varchar(16),
    explanation text,
    evidence text,
    submitted varchar(40) not null
);
create index if not exists feedback_by_turn on answer_feedback(turn_id, owner_digest);
