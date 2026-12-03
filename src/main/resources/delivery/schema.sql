create table if not exists replay_installation (revision integer primary key);
create table if not exists replay_grant (
  member_id varchar(40) not null, scope varchar(40) not null, primary key(member_id, scope)
);
create table if not exists replay_evidence (
  id varchar(80) primary key, topic varchar(100) not null, scope varchar(40) not null,
  version varchar(80) not null, kind varchar(20) not null, title varchar(180) not null,
  location varchar(240) not null, body text not null, reviewer varchar(80), required_count integer
);
create table if not exists replay_conversation (
  id varchar(36) primary key, owner varchar(40) not null
);
create table if not exists replay_turn (
  conversation_id varchar(36) not null references replay_conversation(id),
  position integer not null, payload text not null, primary key(conversation_id, position)
);
