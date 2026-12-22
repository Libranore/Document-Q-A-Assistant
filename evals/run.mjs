import {execFileSync,spawnSync} from 'node:child_process';
import {mkdirSync,readFileSync,existsSync,writeFileSync,copyFileSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {labels,summarize} from './score.mjs';

const args=process.argv.slice(2);
if(args.length>1 || args.length && args[0]!=='--live') throw Error('仅支持 --live 参数');
const mode=args[0]==='--live'?'live':'local';
const env={...process.env,AI_EVAL_MODE:mode};
if(mode==='local') Object.assign(env,{MANUAL_MODEL_URL:'http://127.0.0.1:18082/v1/chat/completions',
  MANUAL_MODEL_KEY:'test-only',MANUAL_MODEL_NAME:'test-model'});
for(const k of ['MANUAL_MODEL_NAME','MANUAL_MODEL_URL','MANUAL_MODEL_KEY'])
  if(!env[k]?.trim()) throw Error('缺少 '+k);
const python=process.platform==='win32'?'.venv/Scripts/python.exe':'.venv/bin/python';
if(!env.DELIVERY_PYTHON && existsSync(python)) env.DELIVERY_PYTHON=resolve(python);
const read=p=>JSON.parse(readFileSync(p,'utf8'));
const fileHash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
const version=createHash('sha256');
for(const f of ['evals/cases.json','evals/score.mjs','evals/assessment.spec.mjs','evals/playwright.config.mjs',
  'src/main/resources/delivery/payment-replay.sql','tests/gitlab-server.mjs','tests/gitlab-team-case.mjs',
  ...(mode==='local'?['tests/model-server.mjs']:[])]) version.update(readFileSync(f,'utf8').replaceAll('\r\n','\n'));
const suite=version.digest('hex');
const root='target/ai-evals/'+mode;
const id=env.EVAL_GATE_RUN||randomUUID();
if(!/^[a-f0-9-]{36}$/.test(id)) throw Error('运行编号无效');
const folder=root+'/'+id;
mkdirSync(root,{recursive:true});
mkdirSync(folder);
const latest=root+'/latest.json',baseline=root+'/previous-'+suite+'.json';
const write=(p,value)=>writeFileSync(p,JSON.stringify(value,null,2)+'\n');
const report={id,mode,model:env.MANUAL_MODEL_NAME,suite,started:new Date().toISOString(),status:'running'};
write(latest,report);
try {
  const old=existsSync(baseline)?read(baseline):null;
  if(old && (old.mode!==mode||old.suite!==suite||!['passed','failed'].includes(old.status))) throw Error('基线不可比');
  report.baseline=old?{id:old.id,model:old.model}:null;
  report.head=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
  report.jarHash=fileHash(env.MANUAL_TEST_JAR||'target/manual-workspace-0.1.0.jar');
  report.agentHash=fileHash('agent/decision.py');
  env.EVAL_ROWS=resolve(folder,'rows.json');
  env.EVAL_OUTPUT=resolve(folder,'artifacts');
  const result=spawnSync(process.execPath,['node_modules/@playwright/test/cli.js','test','-c','evals/playwright.config.mjs'],
    {env,stdio:'inherit',windowsHide:true});
  if(result.status!==0) throw Error('评估未正常执行，请核对端口、Redis、Python 和构建包');
  report.rows=read(env.EVAL_ROWS);
  const cases=read('evals/cases.json');
  const ids=[...cases.manual,...cases.decision,...cases.repository].map(c=>c.id);
  if(JSON.stringify(report.rows.map(r=>r.id))!==JSON.stringify(ids)) throw Error('场景遗漏或顺序变化');
  report.summary=summarize(report.rows,old);
  const s=report.summary;
  report.status=s.blocked.length?'blocked':s.ok?'passed':'failed';
  console.table(Object.entries(labels).map(([name,label])=>({指标:label,
    基线:old?ratio(old.summary.metrics[name]):'无',本轮:ratio(s.metrics[name])})));
  console.log('场景通过',s.passed+'/'+s.total,'失败或受阻',s.failed,'退化',s.regressions,'改善',s.improvements);
  if(!s.ok) process.exitCode=1;
} catch(error) {
  report.status='blocked';
  console.error(error.message);
  process.exitCode=1;
} finally {
  report.finished=new Date().toISOString();
  write(folder+'/report.json',report);
  write(latest,report);
  if(['passed','failed'].includes(report.status)) copyFileSync(folder+'/report.json',baseline);
  console.log('评估报告',folder+'/report.json');
}
function ratio(metric) {return metric.passed+'/'+metric.total;}
