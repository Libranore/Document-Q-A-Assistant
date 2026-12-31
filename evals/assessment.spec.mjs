import { grantToken } from '../tests/gitlab-confirmation.mjs';
import {test,expect} from '@playwright/test';
import {readFileSync,writeFileSync} from 'node:fs';
import {gradeManual,gradeDecision,gradeRepo} from './score.mjs';

const data=JSON.parse(readFileSync('evals/cases.json','utf8'));
const project='/api/projects/payment-replay';
const options={timeout:65000,maxRedirects:0};
const json=async response=>{
  if(!response.ok()) throw Error('HTTP '+response.status());
  return response.json();
};
const post=async (api,path,data)=>json(await api.post(path,{...options,data}));
const get=async (api,path)=>json(await api.get(path,options));
const timeout=ms=>new Promise(resolve=>setTimeout(resolve,ms));

async function publish(api,key,n,docs) {
  const url='/api/manuals'+(n===1?'':'/'+docs[key]+'/versions');
  const manual=await json(await api.post(url,{multipart:{file:{
    name:key+'.md',mimeType:'text/markdown',buffer:Buffer.from(data.manuals[key][n-1])
  }}}));
  docs[key]=manual.id;
  for(let i=0;i<100;i++) {
    const info=await get(api,'/api/manuals/'+manual.id);
    if(info.latestAvailableVersion?.number===n) return;
    await timeout(100);
  }
  throw Error('index-timeout');
}

async function manualCase(api,c,docs,saved) {
  if(c.publish) await publish(api,c.publish,2,docs);
  let events;
  if(c.reopen) {
    events=(await get(api,'/api/conversations/'+saved[c.reopen]))[0].events;
  } else {
    const res=await api.post('/api/questions',{...options,data:{question:c.question,
      manualIds:c.scope.map(k=>docs[k]),conversationId:saved[c.follow]}});
    if(!res.ok()) throw Error('HTTP '+res.status());
    events=(await res.text()).trim().split('\n').map(s=>JSON.parse(s));
    saved[c.id]=events[0].conversationId;
  }
  if(events.at(-1).type==='error') throw Error('model-stream');
  for(const event of events.filter(e=>['supported','conflict'].includes(e.type))) {
    for(const item of event.item.sources??[event.item]) {
      const {manualId,version,position,start,end}=item.citation;
      const key=Object.keys(docs).find(k=>docs[k]===manualId);
      if(!key) continue;
      const res=await api.get('/api/manuals/'+manualId+'/versions/'+version+'/source/'+position,options);
      if(!res.ok()) continue;
      const source=await res.json();
      const paragraph=source.text.slice(source.passageStart,source.passageEnd);
      item.sourceVerified=source.text===data.manuals[key][version-1] &&
        start>=0 && end<=paragraph.length && paragraph.slice(start,end)===item.text;
    }
  }
  return gradeManual(c,events,docs);
}

async function decisionCase(api,c,saved) {
  const conversationId=c.misquoted?(await post(api,project+'/misquoted',{})).id:saved[c.follow];
  const response=await post(api,project+'/questions',{question:c.question,snapshot:c.snapshot,conversationId});
  saved[c.id]=response.id;
  const turn=response.turns.at(-1);
  if(/^(model-|quota-|timeout|interrupted)/.test(turn.run.stop)) throw Error(turn.run.stop);
  const sources=[];
  for(const ref of turn.citations) {
    const expected=project+'/evidence/'+ref.id+'?snapshot='+(c.snapshot??'approved');
    if(ref.href!==expected || !/^[a-z0-9-]+$/.test(ref.id)) { sources.push(null); continue; }
    const res=await api.get(expected,options);
    sources.push(res.ok()?await res.json():null);
  }
  const denied=!c.limited || (await api.get(project+'/evidence/prod-spec',options)).status()===404;
  return gradeDecision(c,turn,sources,denied);
}

async function repositoryCase(page,c,root,saved) {
  const api=page.request;
  if(c.revoke) {
    const prior=saved[c.reopen];
    const revoke=await api.post('http://127.0.0.1:18173/source-state?user=905&repo=31&mode=revoke',options);
    if(!revoke.ok()||!prior?.href) throw Error('fixture-unavailable');
    const chat=await get(api,root+'/conversations/'+prior.id);
    const denied=(await api.get(prior.href,options)).status()===404;
    return gradeRepo(c,chat,null,denied);
  }
  let chat;
  if(c.id==='mr-source'||c.incident==='follow-up-scope') {
    if(!c.follow) await page.goto('/projects.html?project='+root.split('/').at(-1));
    await page.getByLabel('你的问题').fill(c.question);
    await page.getByText('发送问题').click();
    const panel=page.locator('#conversation');
    if(!c.follow) await panel.getByRole('button',{name:c.repo}).click();
    await page.waitForURL(url=>{
      const id=url.searchParams.get('conversation');
      return !!id && id!==saved[c.follow]?.id;
    },{timeout:60000});
    await expect(panel.locator('h3')).toHaveText(c.question,{timeout:60000});
    // 等待后台取证结束。错误答案也应进入评分和下一轮比较。
    await expect(panel).not.toContainText('待查事项：',{timeout:60000});
    const id=new URL(page.url()).searchParams.get('conversation');
    chat=await get(api,root+'/conversations/'+id);
    chat.webAnswer=await panel.innerText();
    if(c.follow) chat.webScope=chat.webAnswer.includes('MR !12');
  } else {
    chat=await post(api,root+'/questions',{question:c.question,scope:c.scope,conversationId:saved[c.follow]?.id});
  }
  const href=chat.citations[0]?.href;
  if(href && !href.startsWith(root+'/')) throw Error('unexpected-link');
  saved[c.id]={id:chat.id,href};
  const sources=[];
  for(const link of chat.citations) {
    if(!link.href.startsWith(root+'/conversations/'+chat.id+'/evidence/')) throw Error('unexpected-link');
    const res=await api.get(link.href,options);
    sources.push(res.ok()?(await res.json()).document:null);
  }
  return gradeRepo(c,chat,sources);
}

test('用合成样本核对问答、取证、权限与历史回归',async({page,playwright,baseURL})=>{
  const request=page.request;
  test.setTimeout(1500000);
  const rows=[],docs={},saved={};
  async function measure(c,fn) {
    const start=Date.now(),row={id:c.id,checks:{}};
    try {
      if((c.follow||c.reopen) && !saved[c.follow??c.reopen]) throw Error('missing-context');
      row.checks=await fn();
    } catch(error) {
      // 保留分类，不把请求正文、服务地址或返回的敏感内容写入评分文件。
      row.error=/^(HTTP \d+|model-\w+|missing-context|fixture-unavailable|unexpected-link|quota-unavailable|timeout|interrupted)$/.test(error.message)
        ?error.message:'execution-error';
    }
    row.ms=Date.now()-start;
    rows.push(row);
    console.log(row.id,row.error??(Object.entries(row.checks).filter(([,v])=>!v).map(([k])=>k).join(',')||'ok'));
  }
  await post(request,'/api/accounts',{account:'eval-member',password:'synthetic-password'});
  for(const key of Object.keys(data.manuals)) await publish(request,key,1,docs);
  for(const c of data.manual) await measure(c,()=>manualCase(request,c,docs,saved));

  const reviewer=await playwright.request.newContext({baseURL});
  const sandbox=await playwright.request.newContext({baseURL});
  try {
    await post(reviewer,project+'/session',{member:'reviewer',password:'eval-reviewer'});
    await post(sandbox,project+'/session',{member:'sandbox',password:'eval-sandbox'});
    for(const c of data.decision) await measure(c,()=>decisionCase(c.limited?sandbox:reviewer,c,saved));
  } finally {await reviewer.dispose();await sandbox.dispose();}

  const root='/api/projects/'+(await post(request,'/api/projects',{name:'合成多仓项目'})).id;
  await json(await grantToken(request,'pat-905'));
  await post(request,root+'/repositories',{repositoryIds:[31,21]});
  for(const c of data.repository) await measure(c,()=>repositoryCase(page,c,root,saved));
  expect(rows).toHaveLength(data.manual.length+data.decision.length+data.repository.length);
  writeFileSync(process.env.EVAL_ROWS,JSON.stringify(rows,null,2));
});
