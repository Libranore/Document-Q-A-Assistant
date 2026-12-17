import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';

const get=async (api,url)=>(await api.get(url)).json();
async function post(api,url,data={}) {
  const r=await api.post(url,{data});
  expect(r.status(),await r.text()).toBe(200);
  return r.json();
}
async function setup(page,user,repositoryIds=[31,21]) {
  const api=page.request;
  await post(api,'/api/accounts',{account:'multi-'+randomUUID(),password:'multi-test'});
  const {id}=await post(api,'/api/projects',{name:'分仓发布'});
  const root='/api/projects/'+id;
  await post(api,'/api/gitlab/token',{token:'pat-'+user});
  const link=await post(api,root+'/repositories',{repositoryIds});
  return {api,id,root,link};
}
const state=(user,repo,mode)=>'http://127.0.0.1:18173/source-state?user='+user+'&repo='+repo+'&mode='+mode;
test('同号 MR 独立同步，重复事件去重，故障保留上次成功时间，恢复补齐缺失版本',async({page})=>{
  const {api,id,root,link}=await setup(page,901);
  const listing=async()=> (await get(api,root+'/repositories')).repositories;
  const before=await listing();
  expect(before.map(r=>r.connected)).toEqual([true,true]);
  const last=before.find(r=>r.id===31).lastSuccess;
  expect(Date.parse(last)).toBeGreaterThan(0);
  await page.goto('/projects.html?project='+id);
  await expect(page.locator('#sources')).toContainText('上次成功同步 20');
  await api.post(state(901,31,'fail'));
  await post(api,root+'/sync');
  const failed=(await listing()).find(r=>r.id===31);
  expect(failed).toMatchObject({connected:false,lastSuccess:last});
  const event={project:{id:21,path_with_namespace:'team/pay'},object_kind:'merge_request',user:{username:'mei'},
    object_attributes:{iid:12,action:'approved',updated_at:'2026-04-03T02:00:00Z',last_commit:{id:'b'.repeat(40)}}};
  const notify=secret=>api.post(root+'/gitlab-events',{headers:{'X-Gitlab-Token':secret},data:event});
  expect((await notify(link.hookSecrets[31])).ok()).toBeFalsy();
  for(let i=0;i<2;i++) expect((await notify(link.hookSecrets[21])).ok()).toBeTruthy();
  const decisions=()=>get(api,root+'/decisions');
  const docs=await decisions();
  expect(docs.find(d=>d.document.ref.repository==='team/pay' && d.document.ref.mr===12)
    .document.reviews.filter(r=>r.actor==='mei')).toHaveLength(1);
  await api.post(state(901,31,'update'));
  await api.delete(state(901,31,'fail'));
  await expect.poll(async()=> (await listing()).find(r=>r.id===31)?.lastSuccess,{timeout:15000}).not.toBe(last);
  const recovered=await decisions();
  expect(recovered.filter(d=>d.document.ref.repository==='team/frontend' && d.document.ref.mr===12)
    .map(d=>d.document.ref.sha)).toEqual(['a'.repeat(40),'c'.repeat(40)]);
  expect(JSON.stringify(recovered.filter(d=>d.document.ref.repository==='team/frontend'))).not.toContain('mei');
});
