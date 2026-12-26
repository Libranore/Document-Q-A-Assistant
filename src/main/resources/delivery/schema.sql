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
create table if not exists delivery_account (
  account varchar(64) primary key, salt varchar(50) not null, password_hash varchar(80) not null
);
alter table delivery_account add column if not exists gitlab_revision bigint default 0 not null;
create table if not exists delivery_project (
  id varchar(36) primary key, name varchar(120) not null, creator varchar(64) not null references delivery_account,
  repository varchar(540), hook_secret varchar(80)
);
alter table delivery_project add column if not exists gitlab_host text;
alter table delivery_project add column if not exists repository_id bigint;
alter table delivery_project add column if not exists index_revision bigint default 0 not null;
create table if not exists delivery_repository (
  project varchar(36) references delivery_project, instance text not null, repository_id bigint not null,
  path varchar(540) not null, primary key(project,instance,repository_id)
);
insert into delivery_repository(project,instance,repository_id,path)
  select id,gitlab_host,repository_id,repository from delivery_project
  where gitlab_host is not null and repository_id is not null on conflict do nothing;
alter table delivery_repository add column if not exists hook_secret varchar(80);
alter table delivery_repository add column if not exists attached boolean default true not null;
-- Upgraded associations must continue to resolve the original path-only bookmark digests.
alter table delivery_repository add column if not exists legacy_references boolean default true not null;
create table if not exists delivery_member (
  project varchar(36) references delivery_project, account varchar(64) references delivery_account,
  accepted boolean not null, primary key(project,account)
);
create table if not exists delivery_chat (
  id varchar(36) primary key, project varchar(36) not null references delivery_project,
  account varchar(64) not null references delivery_account, question varchar(500) not null,
  cutoff varchar(40) not null, payload text not null
);
create table if not exists delivery_connection (
  project varchar(36), account varchar(64), credential text not null, last_success varchar(40), healthy boolean not null,
  generation varchar(36) not null, primary key(project,account), foreign key(project,account) references delivery_member(project,account) on delete cascade
);
alter table delivery_connection add column if not exists generation varchar(36) default 'initial' not null;
alter table delivery_connection add column if not exists oauth boolean default false not null;
alter table delivery_connection add column if not exists paused boolean default false not null;
-- Pre-upgrade credentials have no verified user ID and retain their project-only scope.
alter table delivery_connection add column if not exists legacy_user_id bigint;
create index if not exists delivery_legacy_user on delivery_connection(legacy_user_id);
create table if not exists delivery_gitlab_identity_lock (
  instance text not null, user_id bigint not null, primary key(instance,user_id)
);
create table if not exists delivery_gitlab_binding (
  account varchar(64) primary key references delivery_account, instance text not null, user_id bigint not null,
  username text not null, credential text not null, refresh_credential text, expires_at bigint,
  unique(instance,user_id)
);
alter table delivery_gitlab_binding add column if not exists method varchar(12) default 'OAUTH' not null;
create table if not exists delivery_history (
  project varchar(36), account varchar(64), versions text not null, reviews text not null,
  primary key(project,account), foreign key(project,account) references delivery_connection(project,account) on delete cascade
);
create table if not exists delivery_hook (
  project varchar(36) references delivery_project, event_key varchar(80), payload text not null,
  primary key(project,event_key)
);
create table if not exists delivery_dirty_mr (
  project varchar(36) references delivery_project, mr integer not null, revision varchar(36) not null,
  primary key(project,mr)
);

alter table delivery_hook add column if not exists repository_id bigint;
create table if not exists delivery_repository_sync (
  project varchar(36), account varchar(64), instance text, repository_id bigint,
  generation varchar(36) not null, healthy boolean default false not null, last_success varchar(40),
  versions text default '[]' not null, reviews text default '[]' not null,
  primary key(project,account,instance,repository_id),
  foreign key(project,account) references delivery_connection(project,account) on delete cascade,
  foreign key(project,instance,repository_id) references delivery_repository(project,instance,repository_id) on delete cascade
);
alter table delivery_repository_sync add column if not exists sync_failed boolean default false not null;
insert into delivery_repository_sync(project,account,instance,repository_id,generation,healthy,last_success,versions,reviews)
  select c.project,c.account,p.gitlab_host,p.repository_id,c.generation,c.healthy,c.last_success,h.versions,h.reviews
  from delivery_connection c join delivery_project p on p.id=c.project
  join delivery_history h on h.project=c.project and h.account=c.account
  where p.repository_id is not null and p.gitlab_host is not null on conflict do nothing;
create table if not exists delivery_repository_change (
  project varchar(36), instance text, repository_id bigint, mr integer, revision varchar(36) not null,
  primary key(project,instance,repository_id,mr),
  foreign key(project,instance,repository_id) references delivery_repository(project,instance,repository_id) on delete cascade
);
insert into delivery_repository_change(project,instance,repository_id,mr,revision)
  select d.project,p.gitlab_host,p.repository_id,d.mr,d.revision from delivery_dirty_mr d
  join delivery_project p on p.id=d.project where p.repository_id is not null and p.gitlab_host is not null on conflict do nothing;
delete from delivery_dirty_mr where project in (select id from delivery_project where repository_id is not null and gitlab_host is not null);

create table if not exists delivery_folder (
    project varchar(36) references delivery_project, name varchar(120), primary key(project,name)
);
create table if not exists delivery_document (
    id varchar(36) primary key, project varchar(36) not null references delivery_project,
    folder varchar(120), filename varchar(255) not null, personal_id varchar(36),
    unique(project,personal_id), foreign key(project,folder) references delivery_folder(project,name)
);
create table if not exists delivery_document_version (
    document varchar(36) references delivery_document, number integer not null, filename varchar(255) not null,
    body text not null, published timestamp with time zone not null, primary key(document,number)
);

create table if not exists delivery_business (
 project varchar(36) references delivery_project, module varchar(255), name varchar(120) not null, excluded boolean not null,
 primary key(project,module)
);

create table if not exists delivery_personal_citation (
 chat varchar(36) references delivery_chat, version_id uuid references manual_version, primary key(chat,version_id)
);
create table if not exists delivery_issue_version (
 project varchar(36) references delivery_project, account varchar(64) references delivery_account, repository varchar(540),
 iid integer, object_id varchar(80), revision varchar(64), occurred timestamp with time zone not null, title text not null, body text not null,
 primary key(project,account,repository,iid,object_id,revision,occurred)
);
create table if not exists delivery_schema_step (name varchar(80) primary key);

create table if not exists delivery_inquiry (
 chat varchar(36) primary key references delivery_chat, phase varchar(16) not null, time_scope varchar(40) not null,
 status varchar(16) not null, reason varchar(100) not null, lease varchar(36),
 due bigint not null default 0, retry_count integer not null default 0, wait_ms bigint not null default 0, waiting_since bigint not null default 0
);

create table if not exists delivery_inquiry_event (
 chat varchar(36) references delivery_inquiry, event_id varchar(64), description varchar(40) not null,
 primary key(chat,event_id)
);

alter table delivery_inquiry_event add column if not exists payload text;

create table if not exists delivery_task (
 id varchar(36) primary key, project varchar(36) not null references delivery_project,
 repository varchar(540) not null, ticket integer not null, mr integer not null, environment varchar(120) not null,
 creator varchar(64) not null, owner_account varchar(64) not null, completed boolean not null default false
);
alter table delivery_task add column if not exists configuration varchar(120) default '' not null;
alter table delivery_task add column if not exists observed_head varchar(64);
alter table delivery_task add column if not exists draft_version integer;
alter table delivery_task add column if not exists target_sha varchar(64);
alter table delivery_task add column if not exists cancellation_reason text;
alter table delivery_task add column if not exists issue_repository_id bigint;
alter table delivery_task add column if not exists merge_requests text;
alter table delivery_task add column if not exists viewed_revision integer;
create table if not exists delivery_task_snapshot (
 task varchar(36) references delivery_task, revision integer, report text not null, recorded varchar(40) not null,
 primary key(task,revision)
);
create table if not exists delivery_task_event (
 task varchar(36) references delivery_task, seq integer, action varchar(16) not null, actor varchar(64) not null,
 assignee varchar(64) not null, occurred varchar(40) not null, primary key(task,seq)
);

create table if not exists model_trace (
    turn_id varchar(36) not null,
    recorded varchar(40) not null,
    payload text not null
);
create index if not exists model_trace_by_turn on model_trace(turn_id,recorded);
