-- Recorded from the v1 browser workspace at commit 1639850, before versioning.
create table if not exists manual (
    id uuid primary key,
    filename varchar not null,
    source_text clob not null,
    status varchar not null,
    received_at timestamp default current_timestamp not null
);
create table if not exists passage (
    manual_id uuid references manual(id),
    position int not null,
    body clob not null,
    primary key (manual_id, position)
);
create table if not exists conversation (
    id uuid primary key,
    busy boolean default false not null
);
create table if not exists conversation_turn (
    id uuid primary key,
    conversation_id uuid references conversation(id) not null,
    turn_order bigint generated always as identity,
    question varchar not null,
    events clob not null,
    status varchar not null
);

INSERT INTO manual(id, filename, source_text, status, received_at) VALUES(UUID '24a0e2f0-e1c1-4ef9-aae2-4758f4da91a0', '升级前支付甲.md', '# 旧版手册

操作前先核对支付渠道。

生产环境支付回调最多重试 3 次。

操作后记录结果。

归档附录：旧版值班电话。', 'READY', TIMESTAMP '2026-11-30 21:37:42.604464');
INSERT INTO manual(id, filename, source_text, status, received_at) VALUES(UUID '377a2156-5a4f-406f-ae50-2be2f29c3e0c', '升级前支付乙.md', '# 旧版手册

操作前先核对支付渠道。

生产环境支付回调最多重试 5 次。

操作后记录结果。

归档附录：旧版值班电话。', 'READY', TIMESTAMP '2026-11-30 21:37:44.521894');
INSERT INTO passage(manual_id, position, body) VALUES(UUID '24a0e2f0-e1c1-4ef9-aae2-4758f4da91a0', 0, '# 旧版手册');
INSERT INTO passage(manual_id, position, body) VALUES(UUID '24a0e2f0-e1c1-4ef9-aae2-4758f4da91a0', 1, '操作前先核对支付渠道。');
INSERT INTO passage(manual_id, position, body) VALUES(UUID '24a0e2f0-e1c1-4ef9-aae2-4758f4da91a0', 2, '生产环境支付回调最多重试 3 次。');
INSERT INTO passage(manual_id, position, body) VALUES(UUID '24a0e2f0-e1c1-4ef9-aae2-4758f4da91a0', 3, '操作后记录结果。');
INSERT INTO passage(manual_id, position, body) VALUES(UUID '24a0e2f0-e1c1-4ef9-aae2-4758f4da91a0', 4, '归档附录：旧版值班电话。');
INSERT INTO passage(manual_id, position, body) VALUES(UUID '377a2156-5a4f-406f-ae50-2be2f29c3e0c', 0, '# 旧版手册');
INSERT INTO passage(manual_id, position, body) VALUES(UUID '377a2156-5a4f-406f-ae50-2be2f29c3e0c', 1, '操作前先核对支付渠道。');
INSERT INTO passage(manual_id, position, body) VALUES(UUID '377a2156-5a4f-406f-ae50-2be2f29c3e0c', 2, '生产环境支付回调最多重试 5 次。');
INSERT INTO passage(manual_id, position, body) VALUES(UUID '377a2156-5a4f-406f-ae50-2be2f29c3e0c', 3, '操作后记录结果。');
INSERT INTO passage(manual_id, position, body) VALUES(UUID '377a2156-5a4f-406f-ae50-2be2f29c3e0c', 4, '归档附录：旧版值班电话。');
INSERT INTO conversation(id, busy) VALUES(UUID 'db9ea69a-0e02-4e32-b44d-0003b5eb1500', FALSE);
INSERT INTO conversation(id, busy) VALUES(UUID 'c2fa254a-7b50-4bb5-83fd-50d46e9776d2', FALSE);
INSERT INTO conversation_turn(id, conversation_id, question, events, status) VALUES(UUID '4f3dda63-2bf5-4368-b879-b2d920bd9dad', UUID 'db9ea69a-0e02-4e32-b44d-0003b5eb1500', '支付回调最多会重试多少次？', '[{"scope":[{"id":"24a0e2f0-e1c1-4ef9-aae2-4758f4da91a0","filename":"升级前支付甲.md","status":"READY"}],"type":"scope","conversationId":"db9ea69a-0e02-4e32-b44d-0003b5eb1500"},{"item":{"item":"重试次数","text":"最多重试 3 次","citation":{"manualId":"24a0e2f0-e1c1-4ef9-aae2-4758f4da91a0","filename":"升级前支付甲.md","position":2,"start":8,"end":16}},"type":"supported"},{"missing":[],"type":"complete"}]', 'COMPLETE');
INSERT INTO conversation_turn(id, conversation_id, question, events, status) VALUES(UUID 'c4cfd6cd-ffbb-42b4-95a7-7534f0f56bea', UUID 'c2fa254a-7b50-4bb5-83fd-50d46e9776d2', '生产环境支付回调实际生效的重试次数是多少？', '[{"scope":[{"id":"24a0e2f0-e1c1-4ef9-aae2-4758f4da91a0","filename":"升级前支付甲.md","status":"READY"},{"id":"377a2156-5a4f-406f-ae50-2be2f29c3e0c","filename":"升级前支付乙.md","status":"READY"}],"type":"scope","conversationId":"c2fa254a-7b50-4bb5-83fd-50d46e9776d2"},{"item":{"item":"生产环境支付回调实际生效的重试次数","sources":[{"item":"生产环境支付回调实际生效的重试次数","text":"生产环境支付回调最多重试 3 次。","citation":{"manualId":"24a0e2f0-e1c1-4ef9-aae2-4758f4da91a0","filename":"升级前支付甲.md","position":2,"start":0,"end":17}},{"item":"生产环境支付回调实际生效的重试次数","text":"生产环境支付回调最多重试 5 次。","citation":{"manualId":"377a2156-5a4f-406f-ae50-2be2f29c3e0c","filename":"升级前支付乙.md","position":2,"start":0,"end":17}}]},"type":"conflict"},{"missing":["生产环境支付回调实际生效的重试次数：来源存在冲突，无法从本轮手册确定实际生效的值。"],"type":"complete"}]', 'COMPLETE');
