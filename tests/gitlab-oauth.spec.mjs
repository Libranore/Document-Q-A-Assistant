import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';

async function post(api,url,data={}) {
  const r=await api.post(url,{data});
  expect(r.status()).toBe(200);
  return r.json();
}
async function project(api) {
  const user={account:'oauth-'+randomUUID(),password:'assistant-test'};
  await post(api,'/api/accounts',user);
  const {id}=await post(api,'/api/projects',{name:'只读授权'});
  const root='/api/projects/'+id;
  await post(api,root+'/repository',{repository:'team/pay'});
  return {id,root,user};
}
test('从项目只读授权，回到原项目按本人身份查看仓库资料',async({page})=>{
  const api=page.request,{id,root}=await project(api);
  await page.goto('/projects.html?project='+id);
  await page.getByRole('button',{name:'连接 GitLab',exact:true}).click({timeout:5000});
  await expect(page).toHaveURL(/^http:\/\/127.0.0.1:18173\/oauth\/authorize\?/);
  expect(new URL(page.url()).searchParams.get('scope')).toBe('read_api');
  await page.getByRole('link',{name:'同意授权'}).click();
  await expect(page).toHaveURL('/projects.html?project='+id);
  await expect(page.locator('#repository')).toContainText('@reader101');
  const state=await (await api.get(root+'/connection')).json();
  expect(state).toMatchObject({connected:true,gitlab:{id:101,username:'reader101'}});
  const search=await (await api.get(root+'/search?q=重试')).json();
  expect(search.hits.some(h=>h.path==='Spec.md')).toBeTruthy();
  expect(JSON.stringify([state,search])).not.toMatch(/oauth-secret|refresh-secret|test-client-secret/);
});

async function callback(api,root,id) {
  const {url}=await post(api,root+'/gitlab/authorize');
  const html=await (await api.get(url+'&test_user='+id)).text();
  return new URL(html.match(/href="([^"]+)"/)[1]);
}
const receive=(api,url)=>api.get(url.href,{maxRedirects:0});
const state=async(api,root)=>(await (await api.get(root+'/connection')).json()).gitlab;
test('同一 GitLab 身份并发绑定只有一方成功，换号和重复回调不能覆盖',async({page,request})=>{
  const clients=[page.request,request];
  const roots=await Promise.all(clients.map(async api=>(await project(api)).root));
  const callbacks=await Promise.all(clients.map((api,i)=>callback(api,roots[i],202)));
  await Promise.all(clients.map((api,i)=>receive(api,callbacks[i])));
  const identities=await Promise.all(clients.map((api,i)=>state(api,roots[i])));
  expect(identities.filter(Boolean)).toEqual([{id:202,username:'reader202'}]);
  const i=identities.findIndex(Boolean),api=clients[i],root=roots[i];
  expect((await receive(api,callbacks[i])).status()).toBe(400);
  const changed=await receive(api,await callback(api,root,203));
  expect(changed.headers().location).toContain('oauth=conflict');
  expect(await state(api,root)).toEqual(identities[i]);
  expect((await api.post(root+'/connection',{data:{token:'another'}})).status()).toBe(409);
});
test('取消、拒绝、旧操作、错误会话及移除成员后的回调均不能绑定',async({page,request})=>{
  const {user,root}=await project(request);
  const other=page.request;
  await post(other,'/api/account-session',user);
  const old=await callback(request,root,301);
  const denied=await callback(request,root,302);
  expect((await receive(request,old)).status()).toBe(400);
  expect((await receive(other,denied)).status()).toBe(400);
  const cancel=new URL(denied);
  cancel.searchParams.delete('code');
  cancel.searchParams.set('error','access_denied');
  expect((await receive(request,cancel)).headers().location).toContain('oauth=cancelled');
  expect((await receive(request,denied)).status()).toBe(400);
  expect(await state(request,root)).toBeNull();
  const expired=await receive(request,await callback(request,root,304));
  expect(expired.headers().location).toContain('oauth=failed');
  expect(await state(request,root)).toBeNull();
  const guest=await project(other);
  await post(request,root+'/members',{account:guest.user.account});
  await post(other,root+'/accept');
  const removed=await callback(other,root,303);
  await request.delete(root+'/members/'+guest.user.account);
  expect((await receive(other,removed)).status()).toBe(404);
  expect(await state(other,guest.root)).toBeNull();
});
test('无权读取原仓库的 OAuth 身份不能覆盖项目旧连接',async({request})=>{
  const {root}=await project(request);
  await post(request,root+'/connection',{token:randomUUID()});
  const response=await receive(request,await callback(request,root,401));
  expect(response.headers().location).toContain('oauth=failed');
  expect(await post(request,root+'/sync')).toMatchObject({connected:true,repositoryId:21,gitlab:null});
});
