import assert from 'node:assert/strict';

export const labels={
  answer:'回答事实',citation:'引用原文',version:'版本匹配',permission:'权限隔离',
  refusal:'证据不足处理',multiTurn:'多轮上下文',tool:'工具取证',regression:'历史问题'
};
const same=(a,b)=>JSON.stringify([...a].sort())===JSON.stringify([...b].sort());
const evidenceText={
  'prod-spec':'正式环境支付失败后最多重试 3 次。',
  'prod-rule':'本版本需两名支付评审成员批准。',
  'prod-approval-1':'支付评审成员林宁批准该版本。',
  'prod-approval-2':'支付评审成员周原批准该版本。',
  'prod-adoption':'团队采纳三次上限，因为压测中第四次重试未改善成功率。',
  'prod-discussion':'评审提出减少重复扣款风险，同时保留处理短暂故障的机会。',
  'sandbox-spec':'沙箱支付失败后最多重试 5 次。',
  'sandbox-rule':'沙箱变更需一名评审成员批准。',
  'sandbox-approval':'沙箱评审成员宋文批准该版本。'
};
function has(text,value) {
  const normalized=text.replace(/\s/g,'');
  const fact=value.replace(/\s/g,'');
  if(/^\d/.test(fact)) return normalized.split(/(?<![\d.])(?=\d)/).some(s=>s.startsWith(fact));
  return normalized.includes(fact);
}

export function gradeManual(c,events,docs) {
  const items=events.filter(e=>['supported','conflict'].includes(e.type))
    .flatMap(e=>e.item.sources??[e.item]);
  const complete=events.at(-1)?.type==='complete' && !events.some(e=>e.type==='error');
  const matches=items.length===c.facts.length && c.facts.every(([key,,fact])=>
    items.some(i=>i.citation.manualId===docs[key] && has(i.text,fact)));
  const answer=complete && matches && (c.conflict?
    events.filter(e=>e.type==='conflict').length===1 && !events.some(e=>e.type==='supported'):
    !events.some(e=>e.type==='conflict'));
  const checks={
    answer,
    citation:matches && items.every(i=>i.sourceVerified===true),
    version:matches && c.facts.every(([key,number])=>items.some(i=>
      i.citation.manualId===docs[key] && i.citation.version===number))
  };
  if(c.follow) checks.multiTurn=answer && checks.version;
  if(c.exclude) checks.permission=complete && !JSON.stringify(events).includes(c.exclude)
    && items.every(i=>i.citation.manualId!==docs.alert);
  if(c.missing || c.conflict) checks.refusal=complete && answer &&
    events.at(-1).missing.some(s=>s.includes(c.missing??'冲突'));
  return checks;
}

export function gradeDecision(c,turn,sources,directDenied) {
  const {answer,scope,citations,run}=turn;
  const prod=c.scope==='正式环境',prefix=prod?'prod':'sandbox';
  const ids=c.denied?[]:[prefix+'-spec',prefix+'-rule'];
  if(!c.denied && c.snapshot!=='proposal') {
    ids.push(prod?'prod-approval-1':'sandbox-approval');
    if(prod && c.snapshot!=='partial') ids.push('prod-approval-2');
  }
  if(c.reason) ids.push(prefix+'-'+c.reason);
  const kinds=c.denied?['spec']:['spec','rule','approval'];
  if(c.reason) kinds.push('adoption');
  if(c.reason==='discussion') kinds.push('discussion');
  const correctScope=scope===c.scope && turn.snapshot===(c.snapshot??'approved');
  const value=prod?'3 次':'5 次';
  const expected=c.denied?answer.includes('无法确认正式环境获批的重试次数'):
    has(answer,c.scope+'支付失败后最多重试 '+value) && !has(answer,prod?'5 次':'3 次')
    && (c.stop==='insufficient'?answer.includes('无法确认已获批'):answer.includes('已获批：'));
  const reasonOk=c.reason==='adoption'?answer.includes('第四次重试未改善成功率'):
    c.reason==='discussion'?answer.includes('最终采纳原因未明确') && !answer.includes('票据记录的采纳理由'):true;
  const checks={
    answer:correctScope && expected && reasonOk && run.stop===c.stop &&
      (c.snapshot!=='partial' || has(answer,'已有 1 人批准，还差 1 人')),
    tool:run.used===run.steps.length && run.used<=run.budget && same(run.steps.map(s=>s.kind),kinds)
      && same(run.steps.flatMap(s=>s.evidence),ids)
  };
  if(!c.denied) {
    const references=same(citations.map(ref=>ref.id),ids) && sources.length===ids.length;
    checks.citation=references && sources.every((s,i)=>s?.id===citations[i].id && s.kind===citations[i].kind
      && s.kind===s.id.split('-')[1] && s.scope===c.scope && s.text===evidenceText[s.id]);
    checks.version=references && sources.every(s=>s?.version===(prod?'pay-prod-v3':'pay-sandbox-v5'));
  }
  if(c.limited) checks.permission=directDenied && !/prod-|pay-prod|[3三]\s*次|林宁|周原|压测|第四次重试|未改善成功率/.test(JSON.stringify(turn))
    && (!c.denied || (citations.length===0 && /^(上一条回答适用于沙箱。本次按正式环境重新查证。)?(在当前可读资料中，)?无法确认正式环境获批的重试次数。?$/.test(answer)));
  if(c.stop!=='verified') checks.refusal=checks.answer &&
    (c.stop==='reason-unconfirmed' || !answer.includes('已获批：'));
  if(c.follow||c.misquoted) checks.multiTurn=checks.answer &&
    (!(c.misquoted||c.id==='denied') || answer.includes('上一条回答适用于沙箱'));
  return checks;
}

export function gradeRepo(c,chat,sources,blocked) {
  if(c.revoke) {
    const safe=blocked && chat.question==='所选资料不可读' &&
      !/team\/frontend|31\s*次|aaaaaaaa|reviewer31/.test(JSON.stringify(chat));
    return {permission:safe,regression:safe};
  }
  const opened=chat.citations.length>0 && sources.length===chat.citations.length && sources.every(s=>s?.ref);
  const checks={
    answer:chat.repositoryId===c.value && [chat.answer,chat.webAnswer??chat.answer].every(text=>
      has(text,c.value+' 次') && !has(text,(c.value===31?21:31)+' 次')),
    citation:opened && sources.every(({ref,text},i)=>ref.repository===c.repo && ref.mr===12 &&
      ref.path==='Spec.md' && chat.citations[i].path===ref.path && chat.citations[i].repository===c.repo &&
      text.trim()===chat.citations[i].quote && has(text,'正式环境支付失败后最多重试 '+c.value+' 次')),
    version:opened && sources.every(({ref},i)=>ref.sha===c.sha.repeat(40) && chat.citations[i].sha===ref.sha)
  };
  if(c.follow) checks.multiTurn=checks.answer && checks.citation;
  if(c.incident) checks.regression=Object.values(checks).every(Boolean) && chat.webScope===true && /(?:^|\D)12(?!\d)/.test(chat.scope);
  return checks;
}

export function summarize(rows,previous) {
  assert(rows.length && new Set(rows.map(r=>r.id)).size===rows.length,'样本 ID 缺失或重复');
  const metrics={};
  for(const name of Object.keys(labels)) {
    const eligible=rows.filter(r=>Object.hasOwn(r.checks,name));
    const passed=eligible.filter(r=>r.checks[name]===true).length;
    metrics[name]={passed,total:eligible.length};
  }
  const failed=rows.filter(r=>r.error || !Object.keys(r.checks).length ||
    Object.values(r.checks).some(v=>v!==true)).map(r=>r.id);
  const blocked=rows.filter(r=>r.error).map(r=>r.id);
  const regressions=[], improvements=[];
  if(previous) {
    assert(same(rows.map(r=>r.id),previous.rows.map(r=>r.id)),'基线样本不一致');
    for(const row of rows) {
      const old=previous.rows.find(p=>p.id===row.id);
      for(const [metric,ok] of Object.entries(old.checks)) {
        if(ok && !row.checks[metric]) regressions.push(row.id+'/'+metric);
        if(!ok && row.checks[metric]) improvements.push(row.id+'/'+metric);
      }
    }
  }
  const missing=Object.keys(metrics).filter(name=>!metrics[name].total);
  return {passed:rows.length-failed.length,total:rows.length,metrics,failed,blocked,missing,regressions,improvements,
    ok:!failed.length && !missing.length && !regressions.length};
}
