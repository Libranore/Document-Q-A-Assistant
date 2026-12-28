import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {plan,gateFailures,readCases,overlap,browserEvidence} from './quality-policy.mjs';

const current={fingerprint:'work',mixed:[]};
function complete(policy) {
  const report={...current,run:'one',policy,status:'passed',
    results:Object.fromEntries(policy.checks.map(key=>[key,{status:'passed',passed:1}]))};
  const review={...current,run:report.run};
  if(policy.checks.includes('aiEval')) {
    const data=JSON.parse(readFileSync('evals/cases.json','utf8'));
    const total=data.manual.length+data.decision.length+data.repository.length;
    Object.assign(report.results.aiEval,{run:report.run,suite:'1'.repeat(64),jarHash:'a'.repeat(64),total,passed:total});
  }
  for(const k of policy.reviews) review[k]={passed:true,reviewer:k,evidence:'test fixture'};
  return [current,policy,report,review];
}

test('文档、样式、测试、生产代码按影响选择验证',()=>{
  assert.equal(plan(['README.md'],[]).suite,'static');
  assert.deepEqual(plan(['src/main/resources/static/workspace.css'],[]).reviews,['visual']);
  assert.deepEqual(plan(['tests/manuals.spec.mjs'],[]).tests,['tests/manuals.spec.mjs']);
  assert.equal(plan(['src/main/java/local/workspace/ManualQuestions.java'],[]).suite,'full');
  assert.equal(plan(['tests/missing.spec.mjs'],[]).suite,'full');
  assert.deepEqual(plan(['ops/recovery.sh'],[]).reviews,['standards','spec','human','recovery']);
});
test('工作台入口、样式和依赖都需要完整构建与视觉复核',()=>{
  for (const path of ['frontend/src/main.tsx','frontend/src/style.css','frontend/package-lock.json']) {
    const policy=plan([path],[]);
    assert.equal(policy.level,'high');
    assert.equal(policy.suite,'full');
    assert.deepEqual(policy.reviews,['standards','spec','human','visual']);
  }
});
test('问答评估的运行编号、套件、构建和样本数量必须齐全',()=>{
  for(const invalid of [{run:'other'},{suite:''},{jarHash:null},{passed:0},{total:0}]) {
    const args=complete(plan(['evals/cases.json'],[]));
    Object.assign(args[2].results.aiEval,invalid);
    assert.ok(gateFailures(...args).includes('缺少本轮完整问答评估证据'));
  }
});
test('混合变更取最高等级，手动指定只能提升',()=>{
  const sensitive='src/main/java/local/workspace/delivery/GitLabOAuth.java';
  const p=plan(['README.md',sensitive],[],{risk:'low'});
  assert.equal(p.level,'high');
  assert.equal(p.suite,'full');
  assert.deepEqual(p.reviews,['standards','spec','human']);
  assert.equal(plan(['README.md'],[],{risk:'high'}).level,'high');
  assert.throws(()=>plan([],[],{risk:'auto'}));
});
test('暂存删除后同名重建的文件也属于部分暂存',()=>{
  assert.deepEqual(overlap(['a','b','c'],['b','d'],['a']),['a','b']);
  assert.deepEqual(overlap(['a'],['b'],[]),[]);
});
test('真实环境配置和脚本必须有独立验收证据',()=>{
  for(const path of ['ops/local-live.ps1','ops/local-live.compose.yaml','tests-live/model.spec.mjs']) {
    const args=complete(plan([path],[]));
    delete args[3].live;
    assert.ok(gateFailures(...args).includes('待核实 live'));
  }
});
test('案例关联测试，完整回归覆盖所有历史用例',()=>{
  const cases=readCases();
  const p=plan(['docs/incident-replay/gitlab-instance-switch.json'],cases);
  assert.deepEqual(p.tests,['tests/repository-upgrade.spec.mjs']);
  assert.equal(plan(['pom.xml'],cases).incidents.length,cases.length);
});
test('静态检查通过可放行，旧报告、部分暂存和缺项均拦截',()=>{
  const args=complete(plan(['README.md'],[]));
  assert.deepEqual(gateFailures(...args),[]);
  for(const stale of [{fingerprint:'other',mixed:[]},{...current,mixed:['README.md']}])
    assert.ok(gateFailures(stale,...args.slice(1)).length);
  delete args[2].results.diff;
  assert.ok(gateFailures(...args).length);
});
test('高风险变更要求独立审查及本轮人工确认',()=>{
  const args=complete(plan(['compose.yaml'],[]));
  const [s,p,r,v]=args;
  assert.deepEqual(gateFailures(...args),[]);
  for(const changes of [{run:'old'},{human:null},{spec:v.standards},{recovery:{passed:true}},
    {human:{...v.human,passed:false}}]) assert.ok(gateFailures(s,p,r,{...v,...changes}).length);
  for(const bad of [{status:'failed'},{policy:plan([],[])},{results:{}}])
    assert.ok(gateFailures(s,p,{...r,...bad},v).length);
  r.results.playwright.passed=0;
  assert.ok(gateFailures(...args).length);
});

test('专项验证只报告实际执行的升级场景，漏跑关联测试不能放行',()=>{
  const plan={tests:['tests/manuals.spec.mjs'],incidents:[]};
  const spec={file:'manuals.spec.mjs',title:'查询',tests:[{status:'expected',expectedStatus:'passed'}]};
  const data={stats:{expected:1},suites:[{specs:[spec]}]};
  assert.equal(browserEvidence(data,plan,[]).upgrade,'not-run');
  assert.throws(()=>browserEvidence(data,{...plan,tests:['tests/search.spec.mjs']},[]),/未执行所选文件/);
  const c={id:'case',test:{file:'tests/manuals.spec.mjs',anchor:'其他'}};
  assert.throws(()=>browserEvidence(data,{...plan,incidents:['case']},[c]),/未执行历史用例/);
  const upgrade={...spec,file:'repository-upgrade.spec.mjs',title:'单仓库升级并再次启动'};
  data.suites[0].specs.push(upgrade);
  data.stats.expected++;
  assert.equal(browserEvidence(data,plan,[]).upgrade,'previous-jar');
  data.stats.skipped=1;
  assert.throws(()=>browserEvidence(data,plan,[]));
});
