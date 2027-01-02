-- Older in-flight deep runs have no comparable authorization or evidence snapshot.
alter table delivery_inquiry add column evidence_revision varchar(64);
