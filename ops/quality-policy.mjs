import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync, readdirSync, lstatSync, readlinkSync} from 'node:fs';
import assert from 'node:assert/strict';

const git = (...args) => execFileSync('git', args, {encoding:'utf8', windowsHide:true, maxBuffer:16*1024*1024});
const names = (...args) => git(...args).split('\0').filter(Boolean);
const hash = data => createHash('sha256').update(data).digest('hex');

export function snapshot(ref='HEAD') {
  const head=git('rev-parse','HEAD').trim();
  const base=git('rev-parse','--verify','--end-of-options',ref+'^{commit}').trim();
  const changed=(...args)=>names('diff','--name-only','--no-renames','-z',...args,'--');
  const staged=changed('--cached');
  const unstaged=new Set(changed());
  const untracked=names('ls-files','--others','--exclude-standard','-z').filter(f=>!f.startsWith('.idea/'));
  const paths=[...new Set([...changed(base),...unstaged,...staged,...untracked])].sort();
  const content=paths.map(f=>{
    let stat;
    try { stat=lstatSync(f); } catch(e) { if(e.code==='ENOENT') return [f,'deleted']; throw e; }
    if(stat.isSymbolicLink()) return [f,'link',readlinkSync(f)];
    assert(stat.isFile(),'请单独核实特殊路径 '+f);
    return [f,stat.mode,hash(readFileSync(f))];
  });
  const index=git('diff','--cached','--raw','--no-abbrev','-z','--');
  const deleted=changed('--cached','--diff-filter=D');
  return {base,head,paths,mixed:overlap(staged,unstaged,deleted.filter(existsSync)),
    fingerprint:hash(JSON.stringify([base,head,index,content]))};
}

export function overlap(staged,unstaged,recreated) {
  const outsideIndex=new Set([...unstaged,...recreated]);
  return staged.filter(f=>outsideIndex.has(f));
}

const casesDir='docs/incident-replay/';
export function readCases() {
  const items=readdirSync(casesDir).filter(f=>f.endsWith('.json')).map(file=>{
    const c=JSON.parse(readFileSync(casesDir+file,'utf8'));
    for(const field of ['source','impact','cause','gap','risk','prevention','evidence','regression'])
      assert(typeof c[field]==='string' && c[field].trim(),file+' 缺少 '+field);
    if(c.test) {
      assert(/^tests\/[\w-]+\.spec\.mjs$/.test(c.test.file) && c.test.anchor?.trim(),file+' 测试路径或锚点无效');
      assert(readFileSync(c.test.file,'utf8').includes(c.test.anchor),file+' 测试锚点已失效');
    } else assert(c.manualReason?.trim(),file+' 缺少手工验证说明');
    if(c.review) {
      const r=c.review;
      assert(r.prompt?.trim() && r.rubric?.trim() && r.files?.length && r.before!==r.after &&
        [r.before,r.after].every(ref=>/^[0-9a-f]{40}$/.test(ref)),file+' 快照配置不完整');
    } else assert(c.pending?.trim(),file+' 缺少快照待补原因');
    return {...c,id:file.slice(0,-5)};
  });
  assert(items.length,'缺少历史案例');
  return items;
}

const levels=['low','medium','high'];
function classify(f) {
  if(f.startsWith('frontend/')) return ['high','工作台会话、交互或前端构建'];
  if(f.startsWith('evals/')) return ['high','问答评估样本、判定规则或执行环境'];
  if (/^(?:ops\/|\.github\/|\.gitlab-ci|\.githooks\/|agent\/|tests-release\/|Dockerfile|compose\.|pom\.xml|package(?:-lock)?\.json|playwright\.)/.test(f)
    || /\/delivery\/|\/(?:PersonalScope|Workspace|Manuals)\.java$|\/projects\.js$|\.(sql|properties|ya?ml)$/.test(f))
    return ['high','授权、交付、存储、运行或验证基础设施'];
  if (/^docs\/incident-replay\/.*\.json$/.test(f) || /^(?:AGENTS|CLAUDE)\.md$/.test(f))
    return ['medium','审查规则或历史样本'];
  if (/\.(md|txt|css)$/i.test(f)) return ['low','文档或样式'];
  return ['medium','功能、测试或未分类改动'];
}

export function plan(paths,cases,{risk='low',full=false}={}) {
  assert(levels.includes(risk),'风险等级需为 low、medium 或 high');
  const reasons=paths.map(path=>{const [level,reason]=classify(path);return {path,level,reason};});
  const level=levels[Math.max(levels.indexOf(risk),...reasons.map(r=>levels.indexOf(r.level)))];
  const all=full || level==='high' || !paths.length;
  const impacted=cases.filter(c=>all || paths.some(f=>f===casesDir+c.id+'.json' ||
    c.review?.files.includes(f) || f===c.test?.file));
  const reviews=level==='high'?['standards','spec','human']:level==='medium'?['independent']:[];
  if(paths.some(f=>f.startsWith('frontend/') || /^src\/main\/resources\/static\/|^\.scratch\/.*\.(html|css)$/.test(f))) reviews.push('visual');
  if(paths.some(f=>/^(?:Dockerfile|compose\.|ops\/recovery|tests-release\/|playwright\.release)/.test(f))) reviews.push('recovery');
  if(paths.some(f=>/^(?:tests-live\/|playwright\.live|ops\/local-live\.)/.test(f))) reviews.push('live');
  if(impacted.some(c=>!c.test)) reviews.push('manual');
  const tests=new Set(impacted.filter(c=>c.test).map(c=>c.test.file));
  for(const f of paths) {
    if(/^tests\/[\w-]+\.spec\.mjs$/.test(f) && existsSync(f)) tests.add(f);
    else if(level!=='low' && !/^(?:docs\/|\.scratch\/|examples\/)|\.md$/.test(f)) {
      // Unknown dependencies cannot safely be covered by a single spec.
      return result('full');
    }
  }
  return result(all?'full':tests.size?'selected':'static');
  function result(suite) {
    return {level,reasons,suite,tests:suite==='selected'?[...tests].sort():[],reviews,
      incidents:impacted.map(c=>c.id),checks:['diff','policy','syntax',...(suite==='static'?[]:['build','playwright']),
        ...(suite==='full'?['aiEval']:[])]};
  }
}

export function browserEvidence({stats,suites},policy,cases) {
  assert(stats.expected>0 && !stats.skipped && !stats.unexpected && !stats.flaky,
    '存在未通过、跳过或不稳定用例，或未执行任何测试');
  const titles=new Set(), files=new Set();
  function collect(s) {
    for(const spec of s.specs??[]) {
      assert(spec.tests.length && spec.tests.every(t=>t.expectedStatus==='passed' && t.status==='expected'),
        '未正常通过 '+spec.title);
      const file=spec.file.replaceAll('\\','/').replace(/^tests\//,'');
      files.add('tests/'+file);
      titles.add(file+'\0'+spec.title);
    }
    for(const child of s.suites??[]) collect(child);
  }
  collect({suites});
  assert(titles.size,'没有已通过的测试明细');
  for(const file of policy.tests) assert(files.has(file),'未执行所选文件 '+file);
  const matched=cases.filter(c=>policy.incidents.includes(c.id)&&c.test);
  const keys=new Set();
  for(const c of matched) {
    const key=c.test.file.slice('tests/'.length)+'\0'+c.test.anchor;
    assert(titles.has(key),'未执行历史用例 '+c.id);
    keys.add(key);
  }
  const ran=prefix=>[...titles].some(t=>t.startsWith('repository-upgrade.spec.mjs\0'+prefix));
  return {passed:stats.expected,skipped:stats.skipped,flaky:stats.flaky,
    upgrade:ran('单仓库升级')?'previous-jar':ran('单仓库重启')?'same-version':'not-run',
    matchedCases:matched.length,matchedTests:keys.size};
}

export function gateFailures(current,policy,report,review) {
  const errors=[];
  if(current.mixed.length) errors.push('暂存与未暂存内容重叠，拆分后重新验证');
  if(current.fingerprint!==report.fingerprint) errors.push('验证后内容或暂存区已变更');
  if(JSON.stringify(report.policy)!==JSON.stringify(policy)) errors.push('验证计划不一致');
  if(report.status!=='passed') errors.push('自动验证未通过');
  for(const check of policy.checks) if(report.results?.[check]?.status!=='passed') errors.push('未通过 '+check);
  if(policy.suite!=='static' && !(report.results?.playwright?.passed>0)) errors.push('没有通过的浏览器用例');
  if(policy.checks.includes('aiEval')) {
    const ev=report.results?.aiEval;
    const data=JSON.parse(readFileSync('evals/cases.json','utf8'));
    const count=data.manual.length+data.decision.length+data.repository.length;
    if(!ev || ev.run!==report.run || !/^[0-9a-f]{64}$/.test(ev.suite) || !/^[0-9a-f]{64}$/.test(ev.jarHash) ||
      ev.passed!==count || ev.total!==count || !count) errors.push('缺少本轮完整问答评估证据');
  }
  if(policy.reviews.length) {
    if(!review || review.run!==report.run || review.fingerprint!==current.fingerprint) errors.push('缺少本轮审查记录');
    else {
      for(const key of policy.reviews) {
        const entry=review[key];
        if(entry?.passed!==true || !entry.reviewer?.trim() || !entry.evidence?.trim()) errors.push('待核实 '+key);
      }
      if(policy.level==='high' && review.standards?.reviewer?.trim()===review.spec?.reviewer?.trim())
        errors.push('规范和需求须独立审查');
    }
  }
  return errors;
}
