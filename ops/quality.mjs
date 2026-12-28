import {spawnSync} from 'node:child_process';
import {existsSync,readFileSync,writeFileSync,mkdirSync,copyFileSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {randomUUID,createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {snapshot,readCases,plan,gateFailures,browserEvidence} from './quality-policy.mjs';
import {batchId,recordRetro} from './retro.mjs';

const dir='target/quality-gate';
const latest=dir+'/report.json';
const read=file=>JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const write=(path,obj)=>writeFileSync(path,JSON.stringify(obj,null,2)+'\n');
const win=process.platform==='win32';
const node=process.execPath;

function run(cmd,args,env=process.env) {
  console.log('>',cmd,...args);
  const p=spawnSync(cmd,args,{env,stdio:'inherit',windowsHide:true});
  if(p.error) throw p.error;
  if(p.status!==0) throw Error(cmd+' 退出 '+(p.signal||p.status));
}

function saveReport(report) {
  report.finished=new Date().toISOString();
  write(dir+'/'+report.run+'/report.json',report);
  write(latest,report);
  console.log('报告',latest);
  // 独立保存每次尝试。复盘记录异常不得覆盖真实的验证结果。
  try {console.log('本地复盘',recordRetro(report));}
  catch(error) {console.warn('复盘未完成，请核对后运行 npm run retro',error.message);}
}

function verify(current,policy,options,cases,start) {
  const id=start.run, folder=dir+'/'+id;
  const report={...current,policy,options,...start,status:'running',
    results:Object.fromEntries(policy.checks.map(k=>[k,{status:'not-run'}]))};
  write(latest,report);
  const env={...process.env};
  const python=win?'.venv/Scripts/python.exe':'.venv/bin/python';
  if(!env.DELIVERY_PYTHON && existsSync(python)) env.DELIVERY_PYTHON=resolve(python);
  const steps={
    diff() { run('git',['diff','--check',current.base,'--']); },
    policy() { run(node,['--test','ops/quality.test.mjs','ops/parallel-plan.test.mjs','ops/parallel.test.mjs','ops/retro.test.mjs','evals/score.test.mjs']); },
    syntax() {
      for(const file of current.paths) {
        if(!existsSync(file) || file.startsWith('.scratch/')) continue;
        if(/\.(?:js|mjs|cjs)$/.test(file)) run(node,['--check','./'+file]);
        if(file.endsWith('.py')) run(env.DELIVERY_PYTHON || 'python',['-m','py_compile','./'+file]);
      }
    },
    build() {
      if(win) run('cmd.exe',['/d','/c','mvn -q package'],env);
      else run('mvn',['-q','package'],env);
      env.MANUAL_TEST_JAR=resolve(folder,'app.jar');
      copyFileSync('target/manual-workspace-0.1.0.jar',env.MANUAL_TEST_JAR);
    },
    playwright() {
      const output=resolve(folder,'playwright.json');
      env.PLAYWRIGHT_JSON_OUTPUT_FILE=output;
      run(node,['node_modules/@playwright/test/cli.js','test','--forbid-only','--config=playwright.config.mjs',
        '--workers=4','--reporter=dot,json','--output='+folder+'/results',...policy.tests],env);
      return browserEvidence(read(output),policy,cases);
    },
    aiEval() {
      run(node,['evals/run.mjs'],{...env,EVAL_GATE_RUN:id});
      const result=read('target/ai-evals/local/'+id+'/report.json');
      const jarHash=createHash('sha256').update(readFileSync(env.MANUAL_TEST_JAR)).digest('hex');
      if(result.mode!=='local' || result.id!==id || result.jarHash!==jarHash ||
        result.status!=='passed' || !result.summary.ok || result.summary.total!==result.rows.length)
        throw Error('本地问答评估未通过');
      return {run:result.id,suite:result.suite,jarHash,passed:result.summary.passed,total:result.summary.total};
    }
  };
  try {
    for(const name of policy.checks) {
      report.results[name]={status:'running'};
      write(latest,report);
      const details=steps[name]();
      report.results[name]={status:'passed',...details};
    }
    if(snapshot(current.base).fingerprint!==current.fingerprint) throw Error('验证期间发生改动，请重跑');
    if(policy.reviews.length) {
      const review={run:id,fingerprint:current.fingerprint};
      for(const key of policy.reviews) review[key]={passed:null,reviewer:'',evidence:''};
      write(folder+'/review.json',review);
      console.log('审查记录',folder+'/review.json');
    }
    report.status='passed';
    console.log('自动检查通过，交付条件另用 npm run gate 核对');
  } catch(e) {
    for(const result of Object.values(report.results)) if(result.status==='running') result.status='failed';
    report.status='failed';
    report.error=e.message;
    throw e;
  } finally {
    saveReport(report);
  }
}

function main() {
  const {values,positionals}=parseArgs({allowPositionals:true,options:{
    base:{type:'string'},risk:{type:'string'},full:{type:'boolean'},batch:{type:'string'}
  }});
  const [action]=positionals;
  if(positionals.length!==1 || !['plan','gate','verify'].includes(action)) throw Error('用法 plan | verify | gate');
  if(action==='gate' && !existsSync(latest)) throw Error('请先运行 npm run verify');
  if(action==='gate' && Object.keys(values).length) throw Error('gate 自动读取最近一次验证范围');
  if(values.batch!==undefined && batchId(values.batch).startsWith('run-')) throw Error('run- 前缀保留给单轮验证');
  const start={run:randomUUID(),started:new Date().toISOString()};
  if(action==='verify') {
    mkdirSync(dir+'/'+start.run,{recursive:true});
    write(latest,{...start,status:'preparing'});
  }
  const report=action==='gate'?read(latest):null;
  if(report && (!/^[0-9a-f-]{36}$/.test(report.run) || !report.policy?.reviews)) throw Error('没有完整验证记录');
  const options=report?.options??values;
  let current,cases,policy;
  try {
    current=snapshot(options.base);
    cases=readCases();
    policy=plan(current.paths,cases,options);
  } catch(error) {
    if(action==='verify') saveReport({...start,...current,options,status:'failed',
      policy:{suite:'preparation',checks:['preparation']},results:{preparation:{status:'failed'}}});
    throw error;
  }
  console.log('风险',policy.level,'测试范围',policy.suite,'历史案例',policy.incidents.length,'额外证据',policy.reviews);
  if(action==='plan') {
    console.table(policy.reasons);
    console.log('测试',policy.tests,'历史案例',policy.incidents);
  } else if(action==='verify') verify(current,policy,options,cases,start);
  else {
    const file=dir+'/'+report.run+'/review.json';
    const errors=gateFailures(current,policy,report,existsSync(file)?read(file):null);
    if(errors.length) throw Error(errors.join('，')+'。详见 '+latest);
    console.log('交付检查通过',current.fingerprint);
  }
}
try { main(); } catch(e) {console.error(e.message);process.exitCode=1;}
