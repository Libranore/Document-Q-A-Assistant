import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {attempt,batchId,markdown,overview,recordRetro,summarize} from './retro.mjs';
import {history,historicalBatch,historicalMarkdown} from './retro-history.mjs';

const sample=(status='passed',suite='full',start=1)=>({
  options:{batch:'trial'},run:randomUUID(),base:'f'.repeat(40),head:'a'.repeat(40),fingerprint:'c'.repeat(64),
  started:new Date(start*1000).toISOString(),finished:new Date((start+4)*1000).toISOString(),
  policy:{checks:['playwright'],suite},status,results:{playwright:{status,passed:2,matchedCases:3}},
  error:'PRIVATE-MARKER',paths:['PRIVATE-MARKER']
});
const group=(...items)=>({evidence:'核对记录',items});
const empty=()=>({firstAcceptance:null,findings:null,interventions:null,recurrences:null,
  developmentMinutes:null,actions:[]});

test('七批原始行号、合并与排除口径一致，原文变化必须重核',()=>{
  const rows=history();
  assert.equal(historicalMarkdown(rows),readFileSync('docs/workflow-retro/gitlab-oauth.md','utf8').replaceAll('\r\n','\n'));
  assert.deepEqual(rows.map(r=>r.valid),[7,8,5,5,9,7,3]);
  assert.deepEqual(rows.map(r=>r.omissions),[4,5,5,4,8,7,3]);
  assert.deepEqual(rows.map(r=>r.firstFull),[null,null,true,true,false,null,null]);
  assert.equal(rows.reduce((n,r)=>n+r.reviewRows,0),73);
  const entry=JSON.parse(readFileSync('docs/workflow-retro/gitlab-oauth.json','utf8'))[0];
  const source=readFileSync('.scratch/gitlab-oauth/batch-1-review.md','utf8').replaceAll('\r\n','\n');
  assert.throws(()=>historicalBatch(entry,source+' '));
  assert.throws(()=>historicalBatch({...entry,spec:[...entry.spec,21]},source));
});

test('首次人工决定与自动结果独立，失败重跑累计耗时，覆盖历史案例不算复发',()=>{
  const first=attempt(sample('failed')),retry=attempt(sample('passed','full',7));
  const result=summarize([retry,first]);
  assert.equal(result.firstFull,'failed');
  assert.equal(result.runs.at(-1).status,'passed');
  assert.equal(result.verificationMs,8000);
  for(const key of ['firstAcceptance','valid','omissions','recurrences','falsePositives','developmentMinutes','interventions'])
    assert.equal(result[key],null);
  assert.equal(summarize([attempt(sample('passed','static'))]).firstFull,null);
  assert.equal(overview([result]).rate,null);
  assert(!JSON.stringify(result).includes('PRIVATE-MARKER'));
  assert.throws(()=>summarize([retry,retry]));
  assert.throws(()=>summarize([first,{...retry,batch:'another'}]));
  assert.throws(()=>attempt({...sample(),status:'running'}));
  assert.throws(()=>attempt({...sample(),finished:'2000-01-01-invalid'}));
});

test('需求遗漏是有效问题子集，误报、待判定、复发及人工介入分别计数',()=>{
  const run=attempt(sample());
  const notes={...empty(),firstAcceptance:{run:run.run,passed:false,evidence:'首轮验收退回记录'},
    findings:group({id:'gap',kind:'valid',omission:true,evidence:'验收范围'},
      {id:'bug',kind:'valid',omission:false,evidence:'复现记录'},
      {id:'fp',kind:'false-positive',evidence:'相同条件反证'},
      {id:'unresolved',kind:'pending',evidence:'待核实'}),
    recurrences:group({id:'repeat',incident:'known',evidence:'曾修复，重新复现'}),
    interventions:group(),developmentMinutes:{value:31,evidence:'计时记录'}};
  const s=summarize([run],notes,id=>id==='known');
  assert.deepEqual([s.valid,s.omissions,s.falsePositives,s.pending,s.recurrences,s.interventions,s.developmentMinutes],
    [2,1,1,1,1,0,31]);
  assert.deepEqual(overview([s,{batch:'next',firstAcceptance:true},{batch:'last',firstAcceptance:null}]),
    {batches:3,known:2,passed:1,rate:0.5});
  assert.throws(()=>summarize([run],notes,()=>false));
  assert.throws(()=>summarize([run],{...empty(),firstAcceptance:{run:randomUUID(),passed:true,evidence:'other'}}));
  assert.throws(()=>summarize([run],{...empty(),actions:[{status:'verified',source:'a',change:'b',check:'c'}]}));
  notes.findings.items.push(notes.findings.items[0]);
  assert.throws(()=>summarize([run],notes,()=>true));
});

test('复盘按项目和批次留存，重复读取不重复计数，重跑不能覆盖失败证据或手工记录',()=>{
  const cwd=process.cwd(),dir=mkdtempSync(join(tmpdir(),'qa-retro-test-'));
  try {
    process.chdir(dir);
    const run=sample('failed');
    const file=recordRetro(run);
    const notes=join(dirname(file),'notes.json');
    const content=JSON.stringify({...empty(),interventions:group(),
      firstAcceptance:{run:run.run,passed:false,evidence:'第一次明确退回'}});
    writeFileSync(notes,content);
    recordRetro(run);
    const retry=sample('passed','full',10);
    recordRetro(retry);
    const report=readFileSync(file,'utf8');
    assert.equal(report.split(run.run).length,2);
    assert(report.includes('failed') && report.includes('passed') && !report.includes('PRIVATE-MARKER'));
    assert.equal(readFileSync(notes,'utf8'),content);
    writeFileSync(notes,JSON.stringify({...empty(),firstAcceptance:{run:retry.run,passed:true,evidence:'第二轮通过'}}));
    recordRetro(retry);
    assert(readFileSync(file,'utf8').includes('首次人工验收 未通过'));
    assert.throws(()=>recordRetro({...run,head:'1'.repeat(40)}));
    assert.throws(()=>recordRetro({...run,options:{batch:'another'}}),/其他批次/);
    assert.throws(()=>batchId('../outside'));
    assert.throws(()=>batchId('NUL'));
    assert.throws(()=>batchId('con'));
    assert(!markdown(summarize([attempt(run)])).includes('PRIVATE-MARKER'));
    const result=spawnSync(process.execPath,[join(cwd,'ops','quality.mjs'),'verify','--batch','broken','--base','missing-ref'],
      {cwd:dir,encoding:'utf8',windowsHide:true});
    assert.equal(result.status,1);
    assert(readFileSync('.workflow-retro/broken/report.md','utf8').includes('preparation | failed'));
    assert.equal(JSON.parse(readFileSync('target/quality-gate/report.json','utf8')).status,'failed');
  } finally {
    process.chdir(cwd);
    assert.equal(dirname(realpathSync.native(dir)),realpathSync.native(tmpdir()));
    rmSync(dir,{recursive:true,force:true});
  }
});
