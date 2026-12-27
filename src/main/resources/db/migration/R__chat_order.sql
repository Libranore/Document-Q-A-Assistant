-- Evidence cutoffs can predate the actual question. Keep older writers compatible.
create table if not exists delivery_chat_order (
    chat varchar(36) primary key references delivery_chat(id) on delete cascade,
    asked_at timestamp with time zone not null
);
