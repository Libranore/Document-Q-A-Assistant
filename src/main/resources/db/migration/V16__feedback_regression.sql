-- No free-form text, model input, source content or training records.
create table if not exists feedback_regression (
    id varchar(36) primary key,
    feedback varchar(36) not null references answer_feedback(id),
    project varchar(36) not null references delivery_project(id),
    reviewer_digest varchar(64) not null,
    submitted varchar(40) not null,
    cause varchar(16) not null,
    scenario varchar(24) not null,
    before_result varchar(16) not null,
    after_result varchar(16) not null,
    guard_result varchar(16) not null,
    before_hash varchar(64) not null,
    after_hash varchar(64) not null,
    check_hash varchar(64) not null,
    verdict varchar(16) not null,
    unique(feedback,before_hash,after_hash,check_hash)
);
create index if not exists feedback_by_space on answer_feedback(project,submitted);
