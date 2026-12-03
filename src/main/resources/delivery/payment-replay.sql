-- 人工编写的历史回放。标识和位置仅在此受控项目内有效。
insert into replay_installation values (1);
insert into replay_grant values ('reviewer','正式环境'), ('reviewer','沙箱'), ('sandbox','沙箱');
insert into replay_evidence (id,topic,scope,version,kind,title,location,body,reviewer,required_count) values
('prod-spec','支付失败重试次数','正式环境','pay-prod-v3','spec','Spec 原文','spec/payment.md §2 · 第 8 行','正式环境支付失败后最多重试 3 次。',null,null),
('prod-rule','支付失败重试次数','正式环境','pay-prod-v3','rule','审批规则','MR !31 · 规则 R1','本版本需两名支付评审成员批准。',null,2),
('prod-approval-1','支付失败重试次数','正式环境','pay-prod-v3','approval','批准记录 · 林宁','MR !31 · 事件 101','支付评审成员林宁批准该版本。','lin',null),
('prod-approval-2','支付失败重试次数','正式环境','pay-prod-v3','approval','批准记录 · 周原','MR !31 · 事件 102','支付评审成员周原批准该版本。','zhou',null),
('prod-discussion','支付失败重试次数','正式环境','pay-prod-v3','discussion','评审讨论','MR !31 · 讨论 93','评审提出减少重复扣款风险，同时保留处理短暂故障的机会。',null,null),
('prod-adoption','支付失败重试次数','正式环境','pay-prod-v3','adoption','采纳理由 · 决策票据','票据 #18 · 决议 96','团队采纳三次上限，因为压测中第四次重试未改善成功率。',null,null),
('sandbox-spec','支付失败重试次数','沙箱','pay-sandbox-v5','spec','Spec 原文','spec/sandbox.md §1 · 第 4 行','沙箱支付失败后最多重试 5 次。',null,null),
('sandbox-rule','支付失败重试次数','沙箱','pay-sandbox-v5','rule','审批规则','MR !27 · 规则 R2','沙箱变更需一名评审成员批准。',null,1),
('sandbox-approval','支付失败重试次数','沙箱','pay-sandbox-v5','approval','批准记录 · 宋文','MR !27 · 事件 80','沙箱评审成员宋文批准该版本。','song',null),
('sandbox-discussion','支付失败重试次数','沙箱','pay-sandbox-v5','discussion','评审讨论','MR !27 · 讨论 76','有人提出延长沙箱故障观察窗口。',null,null);
