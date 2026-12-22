import assert from 'node:assert/strict';
import {existsSync,lstatSync,mkdirSync,readdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {history,historicalMarkdown} from './retro-history.mjs';

const home='.workflow-retro';
const read=f=>JSON.parse(readFileSync(f,'utf8').replace(/^\uFEFF/,''));
const json=x=>JSON.stringify(x,null,2)+'\n';
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const digest=/^[a-f0-9]{64}$/;
const suites=['full','selected','static','preparation'];
const text=s=>typeof s==='string' && !!s.trim();
const validId=s=>typeof s==='string' && /^[a-z0-9][a-z0-9_-]{0,79}$/.test(s)
  && !/^(?:nul|aux|con|prn|com[0-9]|lpt[0-9])$/.test(s);
export function batchId(id) {
  assert(validId(id),'批次名应为小写字母或数字开头，限 80 位，可用 - 和 _');
  return id;
}

function checkedDir(path,create) {
  if(create && !existsSync(path)) mkdirSync(path);
  assert(lstatSync(path).isDirectory(),'复盘目录不能是链接');
  return path;
}
function folder(batch,create=false) {
  return checkedDir(join(checkedDir(home,create),batchId(batch)),create);
}

const blank=()=>({firstAcceptance:null,findings:null,recurrences:null,interventions:null,
  developmentMinutes:null,actions:[]});

export function attempt(report) {
  const {run,started,finished,fingerprint,base,head,status,policy,results}=report;
  assert(uuid.test(run));
  if(policy.suite==='preparation') assert(status==='failed');
  else assert(digest.test(fingerprint) && [base,head].every(s=>/^[a-f0-9]{40}$/.test(s)));
  assert(['failed','passed'].includes(status) && suites.includes(policy.suite));
  const elapsedMs=Date.parse(finished)-Date.parse(started);
  assert(elapsedMs>=0,'验证时间无效');
  const failures=policy.checks.filter(k=>results[k].status==='failed');
  assert(status!=='passed'||policy.checks.every(k=>results[k].status==='passed'),'存在未执行的步骤');
  const web=results.playwright,ai=results.aiEval;
  return {batch:batchId(report.options?.batch??'run-'+run),run,base,head,fingerprint,started,finished,
    elapsedMs,suite:policy.suite,status,failures,
    browser:web?.status==='passed'?{passed:web.passed,historicalCases:web.matchedCases}:null,
    ai:ai?.status==='passed'?{passed:ai.passed,total:ai.total}:null};
}

function entries(group,label) {
  if(group===null) return null;
  assert(text(group?.evidence) && Array.isArray(group.items),label+' 需要核对依据和明细');
  const seen=new Set();
  for(const item of group.items) {
    assert(validId(item.id) && !seen.has(item.id) && text(item.evidence),label+' 编号无效、重复或缺少依据');
    seen.add(item.id);
  }
  return group.items;
}

export function summarize(attempts,notes=blank(),incidentExists=id=>existsSync('docs/incident-replay/'+id+'.json')) {
  assert(attempts.length,'没有验证记录');
  const runs=[...attempts].sort((a,b)=>Date.parse(a.started)-Date.parse(b.started));
  const unique=new Set();
  for(const r of runs) {
    assert(r.batch===runs[0].batch && uuid.test(r.run) && !unique.has(r.run),'跨批或重复运行');
    unique.add(r.run);
    assert(['passed','failed'].includes(r.status) && suites.includes(r.suite)
      && r.elapsedMs>=0 && Date.parse(r.finished)-Date.parse(r.started)===r.elapsedMs,'运行状态或耗时无效');
  }
  const {firstAcceptance,developmentMinutes,actions}=notes;
  if(firstAcceptance!==null) {
    assert(typeof firstAcceptance?.passed==='boolean' && unique.has(firstAcceptance.run)
      && text(firstAcceptance.evidence),'首次人工验收缺少本批运行或决定依据');
  }
  if(developmentMinutes!==null)
    assert(Number.isFinite(developmentMinutes?.value) && developmentMinutes.value>=0 &&
      text(developmentMinutes.evidence),'开发耗时需有非负分钟数与证据');
  const findings=entries(notes.findings,'审查');
  for(const f of findings??[]) {
    assert(['valid','false-positive','pending'].includes(f.kind),'审查结论无效');
    assert(f.kind==='valid'?typeof f.omission==='boolean':!f.omission,'仅有效问题可计需求遗漏');
  }
  const recurrences=entries(notes.recurrences,'复发');
  for(const r of recurrences??[]) assert(validId(r.incident) && incidentExists(r.incident),'历史案例不存在');
  const interventions=entries(notes.interventions,'人工介入');
  assert(Array.isArray(actions));
  for(const a of actions) {
    assert(text(a.change) && text(a.check) && text(a.source) && ['open','verified'].includes(a.status)
      && (a.status!=='verified'||text(a.result)),'改进需来源、措施、复验方法和实际结果');
  }
  const count=fn=>findings===null?null:findings.filter(fn).length;
  return {batch:runs[0].batch,runs,
    firstAcceptance:firstAcceptance?.passed??null,firstFull:runs.find(r=>r.suite==='full')?.status??null,
    valid:count(f=>f.kind==='valid'),omissions:count(f=>f.kind==='valid' && f.omission),
    falsePositives:count(f=>f.kind==='false-positive'),pending:count(f=>f.kind==='pending'),
    recurrences:recurrences?.length??null,interventions:interventions?.length??null,
    developmentMinutes:developmentMinutes?.value??null,
    verificationMs:runs.reduce((total,r)=>total+r.elapsedMs,0),actions};
}

export function overview(batches) {
  assert(new Set(batches.map(b=>b.batch)).size===batches.length,'批次重复');
  const ids=batches.flatMap(b=>b.runs?.map(r=>r.run)??[]);
  assert(new Set(ids).size===ids.length,'运行编号已归属于其他批次');
  const known=batches.filter(b=>typeof b.firstAcceptance==='boolean');
  const passed=known.filter(b=>b.firstAcceptance).length;
  return {batches:batches.length,known:known.length,passed,rate:known.length?passed/known.length:null};
}

const show=v=>v===null?'未知':v===true?'通过':v===false?'未通过':String(v);
const seconds=ms=>(ms/1000).toFixed(1);
export function markdown(s) {
  return [
    '# 开发复盘 · '+s.batch,'',
    '首次人工验收 '+show(s.firstAcceptance)+'。首轮完整自动验证 '+show(s.firstFull)+'。交付状态另查 gate。','',
    '| 需求遗漏 | 有效问题 | 误报 | 待判定 | 历史复发 | 人工介入 | 开发分钟 | 累计验证秒 |',
    '| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    '| '+[s.omissions,s.valid,s.falsePositives,s.pending,s.recurrences,s.interventions,s.developmentMinutes,
      seconds(s.verificationMs)].map(show).join(' | ')+' |','',
    '需求遗漏包含在有效问题中。未知不计作零。证据和改进明细见同目录 notes.json。首次人工决定登记后另存 first-acceptance.json。','',
    '| 运行 | 范围 | 自动结果 | 失败步骤 | 秒 | 浏览器通过 | 覆盖历史案例 | 本地问答 |',
    '| --- | --- | --- | --- | ---: | ---: | ---: | ---: |',
    ...s.runs.map(r=>'| '+[r.run,r.suite,r.status,r.failures.join(', ')||'—',seconds(r.elapsedMs),
      r.browser?.passed??'—',r.browser?.historicalCases??'—',r.ai?r.ai.passed+'/'+r.ai.total:'—'].join(' | ')+' |'),
    '','## 待跟踪的改进','',
    ...s.actions.map(a=>'- ['+(a.status==='verified'?'x':' ')+'] '+a.change+'。复验方法为'+a.check
      +'。依据为'+a.source+(a.status==='verified'?'。结果为'+a.result:'')),
    ...(s.actions.length?[]:['尚未登记改进措施。']),''
  ].join('\n');
}

const owner=run=>join(home,run+'.owner');
function load(batch) {
  const dir=folder(batch);
  const rows=readdirSync(dir).filter(f=>f.endsWith('.json') && !['notes.json','first-acceptance.json'].includes(f)).map(f=>{
    const row=read(join(dir,f));
    assert(uuid.test(row.run) && row.batch===batch && f===row.run+'.json' &&
      readFileSync(owner(row.run),'utf8')===batch,'复盘记录与目录不匹配');
    return row;
  });
  const notes=read(join(dir,'notes.json'));
  const first=join(dir,'first-acceptance.json');
  if(existsSync(first)) {
    const saved=read(first);
    if(JSON.stringify(saved)!==JSON.stringify(notes.firstAcceptance))
      console.warn('已保留首个验收决定，后续修改不覆盖首次记录',batch);
    notes.firstAcceptance=saved;
  }
  const result=summarize(rows,notes);
  if(notes.firstAcceptance!==null && !existsSync(first))
    writeFileSync(first,json(notes.firstAcceptance),{flag:'wx'});
  return result;
}
function render(batch) {
  const dir=folder(batch),result=load(batch);
  const file=join(dir,'report.md'),temp=file+'.'+randomUUID();
  writeFileSync(temp,markdown(result),{flag:'wx'});
  renameSync(temp,file);
  return result;
}

// 本地只归档白名单字段，不复制错误日志、模型对话或评审原文。
export function recordRetro(report) {
  const row=attempt(report);
  checkedDir(home,true);
  const ref=owner(row.run);
  if(!existsSync(ref)) writeFileSync(ref,row.batch,{flag:'wx'});
  assert.equal(readFileSync(ref,'utf8'),row.batch,'运行编号已归属于其他批次');
  const dir=folder(row.batch,true);
  const notes=join(dir,'notes.json'),file=join(dir,row.run+'.json');
  if(!existsSync(notes)) writeFileSync(notes,json(blank()),{flag:'wx'});
  if(existsSync(file)) assert.equal(readFileSync(file,'utf8'),json(row),'同一次运行不能替换');
  else writeFileSync(file,json(row),{flag:'wx'});
  render(row.batch);
  return join(dir,'report.md');
}

function main() {
  const {values}=parseArgs({options:{history:{type:'boolean'},summary:{type:'boolean'},batch:{type:'string'}}});
  assert(Object.keys(values).length<=1,'请选择一种复盘范围');
  if(values.history) return console.log(historicalMarkdown(history()));
  if(values.summary) {
    const batches=existsSync(home)?readdirSync(checkedDir(home,false),{withFileTypes:true})
      .filter(d=>d.isDirectory() && !d.name.startsWith('run-')).map(d=>load(d.name)):[];
    console.table(batches.map(({runs,actions,...row})=>({...row,attempts:runs.length})));
    const s=overview(batches);
    for(const b of batches) for(const a of b.actions.filter(a=>a.status==='open'))
      console.log('待复验',b.batch,a.change,a.check);
    return console.log('首次人工验收',s.passed+'/'+s.known,s.rate===null?'未知':(s.rate*100).toFixed(1)+'%',
      '缺证据',s.batches-s.known,'未命名的单轮验证不参与汇总');
  }
  if(values.batch!==undefined) return console.log(markdown(render(batchId(values.batch))));
  const latest=read('target/quality-gate/report.json');
  const file=recordRetro(latest);
  console.log(readFileSync(file,'utf8'));
}

if(import.meta.url===pathToFileURL(process.argv[1]??'').href) {
  try {main();} catch(error) {console.error(error.message);process.exitCode=1;}
}
