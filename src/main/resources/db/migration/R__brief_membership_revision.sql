-- Branches already at V5 without the membership feature need the same schema as V2.
-- Keep the three-column delivery_member compatible with older inserts.
-- Removing a member also retires its invitation identity.
create table if not exists delivery_membership_revision (
  project varchar(36), account varchar(64), revision varchar(36) not null,
  primary key(project,account),
  foreign key(project,account) references delivery_member(project,account) on delete cascade
);
