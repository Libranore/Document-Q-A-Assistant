# 开发批次复盘

[七批历史复盘](gitlab-oauth.md)使用历史审查记录逐条归类。新批次直接从[项目验证](../agents/verification.md)保留每次运行的脱敏摘要，再根据审查记录和实际决定补充人工证据。两组数据分别汇总。

## 开发与复验

```powershell
npm run retro -- --summary
npm run verify -- --batch release-08
npm run retro -- --batch release-08
npm run gate
```

1. 开始开发前查阅上批未完成的改进。给本批选一个项目内唯一的编号，使用小写字母、数字、下划线或连字符，不以 run- 开头，最长 80 位。相同任务返工沿用原编号，新范围另取编号。并行批次使用 `npm run parallel:verify -- --batch release-08`。
2. 每轮 verify 都会保留运行记录，验证准备失败也会记下。没有指定批次时按单次运行归档，未命名单轮不进入跨批汇总。不会根据时间相邻、分支名或相同提交自动合批。只读排期不会生成记录。
3. 在 `.workflow-retro/release-08/notes.json` 补充已核实的证据，执行对应的 retro 命令重新生成 report.md。直接运行 `npm run retro` 可以根据最新验证报告重建本批报告。脚本只写复盘文件，不会代填 review.json 或改变门禁结论。
4. 复验已有改进。只有核对结果后才能将对应的 action 从 open 改为 verified，并说明 result。未验证的措施会在下次汇总中继续显示。若同类缺陷再次出现，按[历史案例流程](../incident-replay/README.md)复现并更新相关测试。

## 记录口径

| 字段 | 证据与计数 |
| --- | --- |
| firstAcceptance | 首次正式人工验收决定，包含本批 run、布尔值 passed 和 evidence。保存后立即运行复盘，首次登记的决定另存 first-acceptance.json。后续返工结果不能覆盖它。跨批通过率只用有明确决定的批次作分母，同时列出未知批数。 |
| findings | 审查发现按同一触发条件和后果去重。valid 为已核实问题，omission 标记其中未满足原需求的子集。false-positive 需反证，pending 表示未裁决。维护性建议和范围外需求单列在审查文档中。 |
| recurrences | 复发事件必须给出已有案例的 incident 编号、前次修复和本次重现证据。运行历史测试或遇到超时不能据此认定复发。 |
| interventions | 按人工处置或改变进程的独立决定计数。同一决定的多条讨论只计一次。例行签字、询问状态和自动重试不计。 |
| developmentMinutes | 用 value 和 evidence 记录开发分钟数与计时依据。约定用实际开发经过时间，排除等候与验证，并行开发重叠部分只计算一次。没有计时记录不推算。 |
| actions | 每项改进包括 source、change、check、status，已验证时另填 result。指向具体规则、测试或流程，并说明怎样判断是否有效。 |

初始值 null 表示未知。findings、recurrences 和 interventions 使用含 evidence 与 items 的对象，核对过且没有事件时才填空数组。每条事件应有唯一 id 和具体 evidence。下面展示填写格式，示例不代表本项目的判定。

```json
{
  "firstAcceptance": null,
  "findings": {
    "evidence": "本批审查文档的两路结论及修订记录",
    "items": [
      {"id":"gap-1","kind":"valid","omission":true,"evidence":"任务 02 的验收条款和对应回归用例"}
    ]
  },
  "recurrences": null,
  "interventions": null,
  "developmentMinutes": null,
  "actions": [
    {"source":"gap-1","change":"补齐撤权后首次读取的测试","check":"对照修复前后的同一请求","status":"open"}
  ]
}
```

首轮完整自动验证取首次选择 full 范围的验证结果，包含套件执行前的构建失败。preparation、static 和 selected 不替代完整验证。累计验证时间为本批每次验证的结束时间减开始时间之和，含失败和重试，不含独立运行的专项联调、人工审查或等待验收时间。失败步骤没有完整计数时用横线表示。

## 证据保存与历史核对

- `.workflow-retro/` 在当前工作区本地保存，已由 Git 忽略，Maven clean 不会清除。每个运行编号只归属一个批次。记录只保留版本标识、耗时、检查结果和人工补充的说明。手填时只写脱敏依据，避免粘贴整段日志、模型对话、账号或密钥。项目不同工作树不自动共享复盘记录。
- 原始自动验证结果在 `target/quality-gate/<运行编号>/report.json`。复盘归档失败会显示警告，需在下一次验证前核对并补录。复盘文件只用于本地追溯，不能认证签署人或抵御手工篡改。进程被强制终止时可能没有结束记录。
- `npm run retro -- --history` 只读重算[历史分类](gitlab-oauth.json)。scope 是规范栏单独确认的问题行，spec 是需求栏的问题行。数组将同一问题的两处意见合并，首项是需求栏行号。skip 记录排除原因。extraGaps 标记规范栏可额外对应的任务验收条件。first 和 final 分别关联首轮结果和最终测试统计的行号。原文指纹或行号变化需人工复核分类。
