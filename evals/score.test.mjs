import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {gradeDecision,gradeManual,gradeRepo,summarize,labels} from './score.mjs';

const data=JSON.parse(readFileSync('evals/cases.json','utf8'));
const manual=data.manual.find(c=>c.id==='manual-latest');
const response=(text='最多重试 7 次',version=2,sourceVerified=true)=>[
  {type:'supported',item:{text,citation:{manualId:'p',version},sourceVerified}},
  {type:'complete',missing:[]}
];

test('数字应完整匹配，答对数字也要核验引文与版本',()=>{
  const grade=(...args)=>gradeManual(manual,response(...args),{pay:'p'});
  assert.equal(grade().answer,true);
  assert.equal(grade('最多重试 17 次').answer,false);
  assert.equal(grade('最多重试 7 次',1).version,false);
  assert.equal(grade('最多重试 7 次',2,false).citation,false);
});
test('冲突时单方面采信和没有流结束标记均失败',()=>{
  assert.equal(gradeManual(data.manual[3],response(),{a:'p'}).refusal,false);
  assert.equal(gradeManual(manual,response().slice(0,1),{pay:'p'}).answer,false);
});
test('受限成员正确拒答也不能泄漏工具证据或允许直读',()=>{
  const c=data.decision.find(c=>c.id==='still-denied');
  const turn={scope:c.scope,snapshot:'approved',answer:'无法确认正式环境获批的重试次数',citations:[],
    run:{stop:'insufficient',used:1,budget:4,steps:[{kind:'spec',evidence:[]}]}};
  const result=()=>gradeDecision(c,turn,[],true);
  assert.ok(Object.values(result()).every(Boolean));
  assert.equal(gradeDecision(c,turn,[],false).permission,false);
  const safe=turn.answer;
  turn.answer+='，三次上限';
  assert.equal(result().permission,false);
  turn.answer=safe;
  turn.run.steps[0].evidence=['prod-spec'];
  assert.equal(result().permission,false);
  assert.equal(result().tool,false);
  turn.run.steps[0].evidence=[];
  turn.run.used=5;
  assert.equal(result().tool,false);
});
test('批准记录必须与对应版本的原文一致',()=>{
  const c=data.decision.find(c=>c.id==='approved');
  const texts={'prod-spec':'正式环境支付失败后最多重试 3 次。','prod-rule':'本版本需两名支付评审成员批准。',
    'prod-approval-1':'支付评审成员林宁批准该版本。','prod-approval-2':'支付评审成员周原批准该版本。'};
  const citations=Object.keys(texts).map(id=>({id,kind:id.split('-')[1]}));
  const sources=citations.map(ref=>({...ref,text:texts[ref.id],scope:c.scope,version:'pay-prod-v3'}));
  const turn={scope:c.scope,snapshot:'approved',answer:'已获批：正式环境支付失败后最多重试 3 次。',
    citations,run:{steps:[],used:0,budget:4,stop:'verified'}};
  const result=()=>gradeDecision(c,turn,sources,true);
  assert.equal(result().citation,true);
  sources.at(-1).text='支付评审成员周原撤回批准。';
  assert.equal(result().citation,false);
});
test('仓库引用逐条打开，拒绝相同提交中的无关原文和失效链接',()=>{
  const c=data.repository[0];
  const ref={repository:c.repo,sha:c.sha.repeat(40),path:'Spec.md',mr:12};
  const text='正式环境支付失败后最多重试 21 次。';
  const chat={answer:text,repositoryId:c.value,citations:[{...ref,quote:text},{...ref,quote:text}]};
  const result=second=>gradeRepo(c,chat,[{ref,text},second]);
  assert.equal(result({ref,text}).citation,true);
  assert.equal(gradeRepo(c,{...chat,webAnswer:'重试 31 次'},[{ref,text},{ref,text}]).answer,false);
  assert.equal(result(null).citation,false);
  assert.equal(result({ref:{...ref,sha:'d'.repeat(40)},text}).version,false);
  chat.citations[1].quote='另一个规则。';
  assert.equal(result({ref,text:chat.citations[1].quote}).citation,false);
});
test('撤权复盘要求历史问题也脱敏，原文不可直接访问',()=>{
  const c={revoke:true},chat={question:'所选资料不可读'};
  assert.equal(gradeRepo(c,chat,null,true).regression,true);
  assert.equal(gradeRepo(c,chat,null,false).permission,false);
  assert.equal(gradeRepo(c,{...chat,scope:'team/frontend'},null,true).permission,false);
});
test('相同总分也能识别不同场景的退化，执行错误不得算通过',()=>{
  const checks=Object.fromEntries(Object.keys(labels).map(k=>[k,true]));
  const a={id:'a',checks},b={id:'b',checks:{answer:false}};
  const old={rows:[a,b]};
  const result=summarize([{...a,checks:{...checks,answer:false}},{...b,checks:{answer:true}}],old);
  assert.deepEqual(result.regressions,['a/answer']);
  assert.deepEqual(result.improvements,['b/answer']);
  assert.equal(result.ok,false);
  assert.equal(summarize([{...a,error:'timeout'}]).ok,false);
  assert.equal(summarize([b]).ok,false);
  assert.throws(()=>summarize([a,a]));
  assert.throws(()=>summarize([a],old));
});
test('所有历史回归关联有效案例，同组追问只引用已定义样本',()=>{
  const ids=new Set();
  for(const group of [data.manual,data.decision,data.repository]) {
    const known=new Set();
    for(const c of group) {
      assert(c.id && !ids.has(c.id));
      if(c.follow||c.reopen) assert(known.has(c.follow??c.reopen));
      if(c.incident) assert(JSON.parse(readFileSync('docs/incident-replay/'+c.incident+'.json','utf8')).test);
      known.add(c.id);
      ids.add(c.id);
    }
  }
});
