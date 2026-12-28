import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';

const text=file=>readFileSync(file,'utf8').replaceAll('\r\n','\n');
const hash=s=>createHash('sha256').update(s).digest('hex');
const path=n=>'.scratch/gitlab-oauth/batch-'+n+'-review.md';

// 分类由人逐条核过。原文一旦改变必须重新核对，不能用移动后的行号继续算分。
export function historicalBatch(entry,source) {
  const {batch,scope,spec,skip,first,final,extraGaps}=entry;
  assert.equal(hash(source),entry.sha256,'请重新核对第 '+batch+' 批原文与分类');
  const lines=['',...source.split('\n')];
  const section=lines.indexOf('## Spec');
  const reviewRows=lines.flatMap((line,i)=>line.startsWith('| ') && !/^\| (?:---|.*发现 \|)/.test(line)?[i]:[]);
  const refs=[...scope,...spec].flat();
  const covered=[...refs,...Object.keys(skip).map(Number)].sort((a,b)=>a-b);
  assert.deepEqual(covered,reviewRows,'审查行必须恰好分类一次');
  assert(scope.every(i=>i<section) && spec.every(group=>[group].flat()[0]>section));
  assert(Object.values(skip).every(reason=>reason.trim()));
  for(const [row,ref] of Object.entries(extraGaps)) {
    assert(scope.includes(Number(row)) && /^\d\d:\d+$/.test(ref),'补充遗漏需关联独立规范意见及任务验收行');
  }
  if(first) {
    const evidence=lines[first[0]].split('首轮全量回归')[1]?.split('。')[0];
    assert(typeof first[1]==='boolean' && evidence?.includes('通过') && first[1]===!evidence.includes('失败'));
  }
  const [line,count,minutes=null]=final;
  assert(lines[line].includes(count+' 项全部通过'));
  if(minutes!==null) assert(lines[line].includes(minutes+' 分钟'));
  return {batch,reviewRows:covered.length,valid:scope.length+spec.length,omissions:spec.length+Object.keys(extraGaps).length,
    fromStandards:Object.keys(extraGaps).length,
    duplicates:refs.length-scope.length-spec.length,excluded:covered.length-refs.length,
    firstFull:first?.[1]??null,passed:count,minutes};
}

export function history() {
  const ledger=JSON.parse(text('docs/workflow-retro/gitlab-oauth.json'));
  assert.deepEqual(ledger.map(r=>r.batch),[1,2,3,4,5,6,7]);
  return ledger.map(entry=>historicalBatch(entry,text(path(entry.batch))));
}

export function historicalMarkdown(rows) {
  const sum=k=>rows.reduce((total,r)=>total+r[k],0);
  const known=rows.filter(r=>r.firstFull!==null);
  const values=rows.map(r=>'| ['+r.batch+'](../../'+path(r.batch)+') | '+[
    r.reviewRows,r.excluded,r.duplicates,r.valid,r.omissions,
    r.firstFull===null?'未知':r.firstFull?'通过':'失败',r.passed,r.minutes??'未知'].join(' | ')+' |');
  return [
    '# GitLab 授权与多仓库交付的七批复盘','',
    '逐条核对每批 Standards 和 Spec 表。每批链接可回到原始记录。分类、合并行和排除理由见[数据文件](gitlab-oauth.json)。','',
    '| 批次 | 原始意见 | 排除 | 重复 | 有效问题 | 其中需求遗漏 | 首轮全量回归 | 最终通过用例 | 最终全量分钟 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |',...values,'',
    '共 '+sum('reviewRows')+' 条审查意见，排除 '+sum('excluded')+' 条，合并 '+sum('duplicates')+' 条重复意见，得到 '+sum('valid')+' 个有效问题。其中至少 '+sum('omissions')+' 个涉及未满足的本批需求，包含规范栏另外识别的 '+sum('fromStandards')+' 个。需求遗漏已计入有效问题。','',
    'Spec 栏保留有行为修正的意见。另将 Standards 栏未重复且可直接对应当批任务验收条件的意见计入下限。数据文件 extraGaps 的键为审查行号，值为任务编号和验收行号。第 2 批虽记录超时日志变化，未明确首轮全量是否通过。','',
    '明确记录首轮全量回归的 '+known.length+' 批中有 '+known.filter(r=>r.firstFull).length+' 批通过。没有足够记录计算首次人工验收通过率、误报、历史缺陷复发、人工介入和开发耗时。最终回归耗时不含前面失败的尝试，不能当作整批验证耗时。','',
    '## 下一批要验证的改进','',
    '- 第 5 批首轮全量失败，最终通过。每轮留存独立记录，复跑后核对首次结果和累计验证耗时仍可见。',
    '- 第 3、4 批均记载首轮全量通过和额外检查发现的问题。涉及权限或身份边界时，检查撤权后的首个请求及切换实例两个场景，分别记录测试与人工决定。',
    '- 第 4、7 批遇到运行中重新打包的干扰。沿用独立构建副本，后续记录相同原因是否再次发生。','',
    '按初审问题计数。排除维护性、文档、范围澄清、后续任务和单纯补测试，排除项不等于误报。第 7 批关于确认期间发生变化的同一条审查意见覆盖撤批和新提交两个回归场景，只计一次。案例目录中的历史案例另行管理。',''
  ].join('\n');
}
