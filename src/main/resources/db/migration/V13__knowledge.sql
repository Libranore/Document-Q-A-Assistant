-- Keep only target/source versions and a deduplication key. No private chat text or FK
-- to a conversation: deleting the conversation must not delete a published version.
create table if not exists knowledge_publication (
    document varchar(36) primary key references delivery_document(id),
    fingerprint varchar(64) not null unique,
    source_document varchar(36) not null,
    source_version integer not null,
    foreign key(source_document,source_version) references delivery_document_version(document,number)
);
create index if not exists knowledge_by_source on knowledge_publication(source_document,source_version);
