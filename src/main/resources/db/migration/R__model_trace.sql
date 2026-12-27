create table if not exists model_trace (
    turn_id varchar(36) not null,
    recorded varchar(40) not null,
    payload text not null
);
create index if not exists model_trace_by_turn on model_trace(turn_id,recorded);
