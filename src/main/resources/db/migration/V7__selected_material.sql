create table delivery_material (
  project varchar(36), account varchar(64), instance text, repository_id bigint, mr integer, sha varchar(64),
  versions text not null, reviews text not null,
  primary key(project,account,instance,repository_id,mr,sha),
  foreign key(project,account,instance,repository_id)
    references delivery_repository_sync(project,account,instance,repository_id) on delete cascade
);
