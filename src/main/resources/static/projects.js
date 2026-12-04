const $ = id => document.getElementById(id);
const node = (tag,text) => Object.assign(document.createElement(tag),{textContent:text});
const params = new URLSearchParams(location.search);
const id = params.get('project');
const path = '/api/projects/' + encodeURIComponent(id);
let account;
async function api(url, method='GET', data) {
  const response = await fetch(url,{method, cache:'no-store', headers:data ? {'Content-Type':'application/json'} : {}, body:data && JSON.stringify(data)});
  if (!response.ok) throw Object.assign(new Error(),{status:response.status});
  const text = await response.text();
  return text && JSON.parse(text);
}
function fail(error) {
  $('error').textContent = ({400:'请核对输入内容。',401:'请先登录或核对账号密码。',403:'无权执行此操作。',404:'资料不存在或目前无权查看。',409:'该记录已经存在。'})[error.status] || '操作失败，请稍后重试。';
}
function handle(element,event,action) {
  element.addEventListener(event,async e=>{
    e.preventDefault(); $('error').textContent='';
    try { await action(e); } catch(error) { fail(error); }
  });
}
function button(label,action) {
  const el=node('button',label); handle(el,'click',action); return el;
}
function go(project,conversation) {
  const query=new URLSearchParams({project});
  if (conversation) query.set('conversation',conversation);
  location.assign('/projects.html?'+query);
}
function form(id,action) {
  const el=$(id);
  handle(el,'submit',e=>action(Object.fromEntries(new FormData(el)),e.submitter));
}
async function members() {
  const rows=await api(path+'/members');
  $('members').replaceChildren(...rows.map(m=>{
    const li=node('li','');
    li.append(node('span',m.account+' · '+(m.accepted?'已加入':'待接受')));
    if(m.account!==account) li.append(button('移除 '+m.account,async()=>{
      await api(path+'/members/'+encodeURIComponent(m.account),'DELETE'); await members();
    }));
    return li;
  }));
}
async function home() {
  $('home').hidden=false;
  const projects=await api('/api/projects');
  $('list').replaceChildren(...projects.map(p=>{
    const li=node('li',p.name+' ');
    li.append(p.accepted?button('进入项目',()=>go(p.id)):button('接受邀请',async()=>{
      await api('/api/projects/'+p.id+'/accept','POST',{}); go(p.id);
    }));
    return li;
  }));
}
function showChat(chat) {
  const article=node('article','');
  article.append(node('h3',chat.question),node('p',chat.answer));
  $('conversation').replaceChildren(article);
  for(const citation of chat.citations || []) {
    const a=node('a',citation.path+' · '+citation.sha.slice(0,8)+' 原文及批准记录');
    const query=new URLSearchParams({project:id,conversation:chat.id,evidence:citation.href.split('/').at(-1)});
    a.href='/projects.html?'+query; article.append(a,node('br',''));
  }
  return article;
}
async function start() {
  try { account=(await api('/api/account-session')).account; }
  catch(error) { if(error.status!==401) throw error; $('auth').hidden=false; return; }
  $('identity').textContent=account; $('session').hidden=false;
  if(!id) { await home(); return; }
  const project=await api(path);
  if(params.has('evidence')) {
    const source=path+'/conversations/'+encodeURIComponent(params.get('conversation'))+'/evidence/'+encodeURIComponent(params.get('evidence'));
    const view=await api(source);
    $('title').textContent='原文及批准记录';
    const panel=document.createElement('section'); $('title').after(panel);
    panel.append(renderDoc(view.document),button('展开审批历史',async()=>{
      const expanded=await api(source+'?expand=true');
      panel.replaceChildren(renderDoc(expanded.document),node('h2','可读的审批历史'),...expanded.history.map(renderDoc));
    }));
    return;
  }
  if(params.has('conversation')) showChat(await api(path+'/conversations/'+encodeURIComponent(params.get('conversation'))));
  $('title').textContent=project.name; $('project').hidden=false;
  await connection(); $('link').hidden=project.creator!==account;
  if(project.creator===account) { await members(); $('owner').hidden=false; }
}
form('auth',async(data,submitter)=>{
  await api(submitter.value==='register'?'/api/accounts':'/api/account-session','POST',data); location.reload();
});
handle($('logout'),'click',async()=>{await api('/api/account-session','DELETE');location.assign('/projects.html');});
form('create',async data=>go((await api('/api/projects','POST',data)).id));
form('invite',async data=>{await api(path+'/members','POST',data);$('invite').reset();await members();});
form('ask',async data=>{const chat=await api(path+'/questions','POST',data);go(id,chat.id);});
window.addEventListener('pageshow',e=>{if(e.persisted) location.reload(); else start().catch(fail);});

function renderDoc(doc) {
  const block=node('article',''), file=node('a',doc.ref.path+' · '+doc.ref.sha);
  file.href=doc.fileUrl;
  block.append(file,node('blockquote',doc.text));
  const labels={approved:'整体获批',unapproved:'整体批准已撤回',approval:'个人批准',unapproval:'个人撤回',
    rules_met:'审批规则已满足',rules_pending:'审批规则尚未满足'};
  for(const r of doc.reviews) {
    const a=node('a',r.at+' · '+(r.actor || 'GitLab')+' · '+labels[r.action]+' '+r.rules);
    a.href=doc.mrUrl+(r.note?'#note_'+r.note:''); block.append(node('br',''),a);
  }
  if(!doc.reviews.length) block.append(node('p','未查到该版本在查询时点的可读审批记录。'));
  return block;
}
async function connection() {
  const state=await api(path+'/connection');
  $('connectionState').textContent=(state.repository || '尚未关联仓库')+' · '+(state.connected?'已连接':'未连接或同步失败')+
    ' · 上次成功同步 '+(state.lastSuccess || '暂无');
  $('connect').hidden=!state.repository; $('sync').hidden=!state.repository;
}
form('link',async data=>{
  const linked=await api(path+'/repository','POST',data);
  $('hook').hidden=false;
  $('hook').textContent='GitLab 合并请求 Webhook 地址 '+location.origin+path+'/gitlab-events · Secret token '+linked.hookSecret;
  await connection();
});
form('connect',async data=>{await api(path+'/connection','POST',data);$('connect').reset();await connection();});
handle($('sync'),'click',async()=>{await api(path+'/sync','POST',{});await connection();});
