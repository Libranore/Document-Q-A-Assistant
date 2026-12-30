alter table delivery_account add column if not exists answer_detail varchar(12) default 'standard' not null
    check (answer_detail in ('concise','standard','detailed'));

create table if not exists chat_detail (
    chat varchar(36) primary key references delivery_chat(id) on delete cascade,
    detail varchar(12) not null check (detail in ('concise','standard','detailed'))
);
