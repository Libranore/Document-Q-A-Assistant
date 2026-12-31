const $ = id => document.getElementById(id);
const node = (tag,text) => Object.assign(document.createElement(tag),{textContent:text});
const params = new URLSearchParams(location.search);
const id = params.get('project');
const path = '/api/projects/' + encodeURIComponent(id);
let account, generation, migrating=false, owner=false;
async function api(url, method='GET', data, headers={}) {
  if(generation) headers={...headers,'X-Session-Generation':generation};
  const response = await fetch(url,{method, cache:'no-store', headers:data ? {...headers,'Content-Type':'application/json'} : headers, body:data && JSON.stringify(data)});
  const runId=response.headers.get("X-Delivery-Run");
  if(response.status===409 && generation) {
    if(headers['X-GitLab-Revision']!=null) {
      if(id) document.documentElement.hidden=true;
      // Unlike a rejected migration, an unbind conflict invalidates the previous identity.
      if(method==='DELETE') bindingChanges.postMessage('invalidate');
    }
    const current=await fetch('/api/account-session',{cache:'no-store'}).then(r=>r.ok && r.json()).catch(()=>null);
    if(current?.generation!==generation) {
      reloadSession();
      throw new Error('账号已切换');
    }
  }
  if (!response.ok) throw Object.assign(new Error(),{status:response.status,runId});
  const text = await response.text();
  // A result may have been in flight across a rebind, even before the next poll.
  // An explicit grant or unbind changes the version itself and navigates away.
  if(pageBinding && url.startsWith(path) && headers['X-GitLab-Revision']==null) await verifyBinding();
  const result=text && JSON.parse(text);
  if(result && response.headers.has('X-GitLab-Revision'))
    result.bindingRevision=response.headers.get('X-GitLab-Revision');
  if(runId && result) result.runId=runId;
  return result;
}
function fail(error) {
  if(bindingStopped) return;
  $('error').textContent = ({400:'请核对输入内容。',401:'请先登录或核对账号密码。',403:'无权执行此操作。',404:'资料不存在或目前无权查看。',409:'操作与当前状态冲突。请重新打开并核对最新内容。',429:'交付核对队列积压，请稍后重试。',504:'取材超时，请稍后重新核对。',503:'服务暂时不可用，请稍后重试。'})[error.status] || '操作失败，请稍后重试。';
  if(error.runId) $('error').textContent+=' 运行标识 '+error.runId;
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
  if (conversation) {query.set('conversation',conversation);for(const [k,v] of Object.entries(queryScope())) if(v) query.set(k,v);}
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
  if(chat.repositoryId!=null) $('askRepository').dataset.selected=chat.repositoryId;
  article.append(node('h3',chat.question),node('p',chat.scope));
  const paragraphs=chat.answer.split('\n').map(line=>node('p',line));
  article.append(...paragraphs);
  $('conversation').replaceChildren(article);
  if(chat.previousId) {
    const link=node('a','查看上一轮');
    link.href='/projects.html?'+new URLSearchParams({project:id,conversation:chat.previousId});
    article.append(link);
  }
  $('newConversation').hidden=!!chat.deliverySources?.length || chat.scope.startsWith('交付任务');
  for(const citation of chat.citations || []) {
    const a=node('a',(citation.repository?.includes('/')?citation.repository+' · ':'')+citation.path+' · '+citation.sha.slice(0,8)+' '+citation.label);
    const query=new URLSearchParams({project:id,conversation:chat.id,evidence:citation.href.split('/').at(-1)});
    a.href='/projects.html?'+query;
    const paragraph=citation.quote && paragraphs.find(p=>p.textContent.includes(citation.quote));
    (paragraph || article).append(node('br',''),a);
  }
  for(const source of chat.deliverySources || []) {
    const link=node('a',source.quote);link.href=source.url;article.append(node('br',''),link);
  }
  if(chat.run && (chat.run.calls || chat.run.waitMs || chat.run.status==='waiting'))
    article.append(node('p','模型调用 '+chat.run.calls+' 次 · 等待 '+(chat.run.waitMs/1000).toFixed(1)+' 秒'));
  if(chat.run && chat.run.status!=='complete') {
    if(['running','waiting'].includes(chat.run.status)) {
      const url=path+'/conversations/'+chat.id;
      const stream=new EventSource(url+'/events');
      const version=[chat.run.status,chat.run.completed.length,chat.run.calls].join('-');
      stream.addEventListener('progress',async event=>{
        if(!article.isConnected) {stream.close();return;}
        if(event.lastEventId===version) return;
        stream.close();
        try {
          const current=await api(url);
          if(article.isConnected) {showChat(current);await unfinished();}
        } catch(error) {fail(error);}
      });
      window.addEventListener('pagehide',()=>stream.close(),{once:true});
    }
    if(chat.run.completed.length) article.append(node('p',chat.run.completed.join(' · ')));
    article.append(node('p',[chat.run.reason,'待查事项：'+chat.run.pending].filter(Boolean).join(' · ')));
    if(chat.run.status==='paused') article.append(button('继续',async()=>{
      showChat(await api(path+'/conversations/'+chat.id+'/resume','POST',{}));
      await unfinished();
    }));
  }
  return article;
}
async function unfinished() {
  const entries=await api(path+'/conversations');
  $('unfinished').replaceChildren(...entries.map(entry=>{
    const link=node('a',entry.question);
    link.href='/projects.html?'+new URLSearchParams({project:id,conversation:entry.id});
    const item=node('li','');item.append(link);return item;
  }));
}
async function start() {
  try { ({account,generation}=await api('/api/account-session')); }
  catch(error) { if(error.status!==401) throw error; $('auth').hidden=false; return; }
  $('identity').textContent=account; $('session').hidden=false;
  if(!id && params.has('account')) {
    $('title').textContent='个人中心';
    $('settings').append($('binding'));
    $('settings').hidden=false;
    await connection();
    return;
  }
  if(!id) { const back=params.get('return'); if(back) {const url=new URL(back,location.origin);if(url.origin===location.origin && url.pathname==='/'){location.replace(url);return;}} await home(); return; }
  await watchBinding();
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
  owner=project.creator===account;
  await connection(); await tasks(); await unfinished(); await library(); await businessList(owner);
  if(project.creator===account) { await members(); $('owner').hidden=false; }
}
const sessionChanges=new BroadcastChannel('workbench-session');
function reloadSession() {
  document.documentElement.hidden=true;
  location.reload();
}
sessionChanges.onmessage=reloadSession;
window.addEventListener('pagehide',()=>{document.documentElement.hidden=true;});
function changedSession() {
  document.documentElement.hidden=true;
  sessionChanges.postMessage('invalidate');
  sessionChanges.close();
}
form('auth',async(data,submitter)=>{
  await api(submitter.value==='register'?'/api/accounts':'/api/account-session','POST',data); changedSession();location.reload();
});
handle($('logout'),'click',async()=>{await api('/api/account-session','DELETE');changedSession();location.assign('/projects.html');});
form('create',async data=>go((await api('/api/projects','POST',data)).id));
form('invite',async data=>{await api(path+'/members','POST',data);$('invite').reset();await members();});
form('ask',async data=>{
  const conversationId=$('newConversation').hidden?null:params.get('conversation');
  const ask=async repositoryId=>{
    const chat=await api(path+'/questions?background=true','POST',{...data,conversationId,scope:{...queryScope(),repositoryId}});
    if(chat.candidates?.length) {
      const article=showChat(chat);
      for(const c of chat.candidates) article.append(button(c.repository,()=>ask(c.repositoryId)));
    } else go(id,chat.id);
  };
  await ask($('askRepository').value===''?null:Number($('askRepository').value));
});
handle($('newConversation'),'click',()=>go(id));
window.addEventListener('pageshow',e=>{if(e.persisted) reloadSession(); else start().catch(fail);});

function renderDoc(doc) {
  const block=node('article',''), file=node('a',doc.ref.path+' · '+doc.ref.sha);
  file.href=doc.fileUrl;
  if(doc.ref.kind==='MERGE_REQUEST' || doc.ref.kind==='ISSUE')
    block.append(node('p',doc.ref.repository+(doc.ref.mr?' · MR !'+doc.ref.mr:'')));
  block.append(file); if(doc.heading) block.append(node('p',doc.heading)); block.append(node('blockquote',doc.text));
  const labels={approved:'整体获批',unapproved:'整体批准已撤回',approval:'个人批准',unapproval:'个人撤回',
    suggestion:'待审修改建议',adoption:'采纳理由',discussion:'讨论意见',hold:'暂缓通知',resume:'恢复通知',rules_met:'审批规则已满足',rules_pending:'审批规则尚未满足'};
  for(const r of doc.reviews) {
    const a=node('a',r.at+' · '+(r.actor || 'GitLab')+' · '+labels[r.action]+' '+r.rules);
    a.href=doc.mrUrl+(r.note?'#note_'+r.note:''); block.append(node('br',''),a);
  }
  if(!doc.reviews.length) block.append(node('p','未查到该版本在查询时点的可读审批记录。'));
  return block;
}
// A second device cannot publish on this browser's BroadcastChannel. Check the
// local authorization version even on evidence pages that skip connection().
let pageBinding, bindingStopped=false;
async function bindingVersion() {
  const response=await fetch('/api/gitlab/version',{
    headers:{'X-Session-Generation':generation},cache:'no-store',redirect:'error',
    signal:AbortSignal.timeout(4000)
  });
  if(!response.ok) throw new Error('无法核对授权');
  const {revision,expired}=await response.json();
  if(typeof revision!=='string' || !/^\d+$/.test(revision) || typeof expired!=='boolean') throw new Error('授权状态无效');
  return revision+':'+expired;
}
async function verifyBinding() {
  const current=await bindingVersion().catch(()=>null);
  if(bindingStopped) throw new Error('授权已失效');
  if(current===pageBinding) return;
  bindingStopped=true;
  if(current!==null) reloadSession();
  else {
    const message=node('p','无法核对 GitLab 授权，请刷新页面。');
    message.setAttribute('role','alert');
    const retry=node('button','刷新页面');
    retry.addEventListener('click',reloadSession);
    document.body.replaceChildren(message,retry);
  }
  throw new Error('请重新核对授权');
}
async function watchBinding() {
  pageBinding=await bindingVersion();
  let checking=false;
  async function check() {
    if(checking || bindingStopped) return;
    checking=true;
    try { await verifyBinding(); }
    catch { stop(); }
    finally { checking=false; }
  }
  function stop() {
    clearInterval(timer);
    document.removeEventListener('visibilitychange',check);
  }
  const timer=setInterval(check,3000);
  document.addEventListener('visibilitychange',check);
  window.addEventListener('pagehide',stop,{once:true});
}

let bindingRevision;
async function changeBinding(url,method,data) {
  const expected=bindingRevision;
  try {
    return await api(url,method,data,{'X-GitLab-Revision':expected});
  } catch(error) {
    if(error.status===409) {
      if(id) {
        // A rejected migration can also return 409 without changing the current identity.
        const current=await api(path+'/connection').catch(()=>null);
        if(expected!=null && current?.bindingRevision===expected && bindingRevision===expected) {
          document.documentElement.hidden=false;
        } else {
          if(method!=='DELETE') bindingChanges.postMessage('invalidate');
          reloadSession();
        }
        throw error;
      }
      bindingRevision=undefined;
      $('oauthState').textContent='';
      $('unbind').hidden=true;
      try {
        await connection();
      } finally {
        if(method!=='DELETE' && bindingRevision!==expected) bindingChanges.postMessage('invalidate');
      }
    }
    throw error;
  }
}
const bindingChanges=new BroadcastChannel('gitlab-binding');
bindingChanges.onmessage=reloadSession;
handle($('unbind'),'click',async()=>{
  if(!confirm('解绑后，所有使用个人授权的项目都将停止同步。项目关联和历史记录会保留。确认解绑？')) return;
  await changeBinding((id?path:'/api')+'/gitlab','DELETE');
  bindingChanges.postMessage('unbound');
  location.replace(id?'/projects.html?project='+encodeURIComponent(id):'/projects.html?account');
});
function grantUrl(action) {
  return (id?path:'/api')+'/gitlab/'+action+(migrating?'?migrate=true':'');
}
handle($('authorize'),'click',async()=>{
  const {url}=await changeBinding(grantUrl('authorize'),'POST',{});
  sessionStorage.setItem('gitlab-return','pending');
  location.assign(url);
});
if(sessionStorage.getItem('gitlab-return')) {
  sessionStorage.removeItem('gitlab-return');
  if(!params.has('oauth') || params.get('oauth')==='conflict') bindingChanges.postMessage('authorized');
}
async function connection() {
  const state=await api(id?path+'/connection':'/api/gitlab');
  bindingRevision=state.bindingRevision;
  $('unbind').hidden=!state.gitlab;
  $('authorize').hidden=!state.oauthConfigured;
  const manual=state.method==='TOKEN';
  migrating=!!state.legacyConnection;
  $('connect').querySelector('button').textContent=migrating?'迁移到个人令牌':'使用个人令牌';
  $('authorize').textContent=migrating?'迁移到 OAuth':manual?'改用 OAuth':state.gitlab?'重新授权 GitLab':'连接 GitLab';
  const message={cancelled:'已取消授权。',conflict:'账号已有其他绑定，请核对 GitLab 身份。',failed:'授权失败，请重新连接。'}[params.get('oauth')];
  $('oauthState').textContent=[state.gitlab?'已绑定 @'+state.gitlab.username+(manual?' · 个人令牌':' · OAuth 2.0'):'尚未绑定 GitLab',state.expired?'授权已失效，请重新授权':'',migrating?'本项目使用旧令牌。迁移成功后仅按个人授权读取，未迁移的项目仍使用各自的旧令牌。':'',message].filter(Boolean).join(' · ');
  if(!id) return;
  const connectionLabel=state.paused?'已断开本项目连接，可在此重新授权':state.connected?'已连接':'未连接或同步失败';
  $('connectionState').textContent=(state.repository || (state.associated?'仓库暂不可读':'尚未关联仓库'))+' · '+connectionLabel+
    ' · 上次成功同步 '+(state.lastSuccess || '暂无')+' · '+(state.connected?'可查本人有权读取的 GitLab、个人与共享资料':'当前可查个人手册和项目共享文档');
  $('disconnect').hidden=state.paused || (!state.lastSuccess && !state.connected);
  $('sync').hidden=state.paused || !state.associated;
  $('link').hidden=true;
  $('candidates').replaceChildren();
  $('chooseRepositories').hidden=!owner || !state.gitlab || state.expired;
  const {repositories,partial}=await api(path+'/repositories');
  $('partial').hidden=!partial;
  const askRepository=$('askRepository');
  askRepository.replaceChildren(option('','自动定位'),option('0','仅本地资料'),...repositories.map(r=>option(r.id,r.path)));
  askRepository.value=askRepository.dataset.selected || params.get('repositoryId') || '';
  for(const name of ['issueRepositoryId','mrRepositoryId']) {
    const select=$('newTask').elements[name], previous=select.value || String(state.repositoryId);
    select.replaceChildren(...repositories.map(r=>option(r.id,r.path)));
    if(repositories.some(r=>String(r.id)===previous)) select.value=previous;
  }
  const selected=new FormData($('search')).getAll('source');
  $('searchSources').replaceChildren(...repositories.map(repo=>{
    const label=node('label',''), input=document.createElement('input');
    input.type='checkbox';input.name='source';input.value=repo.id;
    input.checked=selected.includes(input.value);
    label.append(input,repo.path);
    return label;
  }));
  if(repositories.length>1 || !state.connected && repositories.length) {
    $('connectionState').textContent='可读仓库 '+repositories.length+' 个，已同步 '+repositories.filter(r=>r.connected).length+' 个';
    $('disconnect').hidden=false;
  }
  $('sources').hidden=!repositories.length;
  $('sources').replaceChildren(...repositories.map(repo=>{
    const item=node('li',''),link=node('a',repo.path);
    link.href=repo.url;
    link.rel='noreferrer';
    item.append(link,' · '+(repo.connected?'同步正常':'同步失败')+' · 上次成功同步 '+(repo.lastSuccess || '暂无'));
    if(owner) {
      const detach=button('解除关联',async()=>{
        if(!confirm('解除关联后将停止本项目对此仓库的同步和查询，历史记录会保留。确认解除？')) return;
        const response=await fetch(path+'/repositories/'+repo.id,{method:'DELETE'});
        if(response.status===409) {
          const blocked=await response.json();
          await verifyBinding();
          $('error').replaceChildren(blocked.message);
          for(const task of blocked.tasks) $('error').append(' ',button('查看任务 '+task,()=>openTask(task)));
          return;
        }
        if(!response.ok) throw {status:response.status};
        location.reload();
      });
      detach.setAttribute('aria-label','解除关联 '+repo.path);
      item.append(' ',detach);
    }
    return item;
  }));
}
handle($('chooseRepositories'),'click',async()=>{
  const {repositories}=await api(path+'/repository-candidates');
  const linked=new Set([...$('sources').querySelectorAll('a')].map(a=>a.href));
  const options=repositories.filter(repo=>!linked.has(repo.url)).map(repo=>{
    const label=node('label',''),input=document.createElement('input');
    input.type='checkbox';input.name='repository';input.value=repo.id;
    label.append(input,' '+repo.path);
    return label;
  });
  $('candidates').replaceChildren(...(options.length?options:[node('p','没有可新增的仓库。')]));
  $('link').querySelector('[type=submit]').disabled=!options.length;
  $('link').hidden=false;
});
handle($('cancelLink'),'click',()=>{$('link').hidden=true;});
form('link',async()=>{
  const repositoryIds=new FormData($('link')).getAll('repository').map(Number);
  if(!repositoryIds.length) { $('error').textContent='请先选择仓库。';return; }
  const linked=await api(path+'/repositories','POST',{repositoryIds});
  if(linked.hookSecrets) {
    $('hook').hidden=false;
    $('hook').replaceChildren(node('p','合并请求 Webhook 地址 '+location.origin+path+'/gitlab-events'),
      ...Object.entries(linked.hookSecrets).map(([number,key])=>node('p','仓库 ID '+number+' · Secret token '+key)));
  }
  await connection();
});
form('connect',async(data,submitter)=>{
  $('connect').reset();
  submitter.disabled=true;
  try {
    await changeBinding(grantUrl('token'),'POST',data);
    bindingChanges.postMessage('authorized');
    params.delete('oauth');
    location.replace('/projects.html?'+params);
  } catch(error) {
    if(error.status===403) $('error').textContent='无法核实 GitLab 身份或只读权限，请检查个人令牌。';
    else if(error.status===409) $('error').textContent='绑定冲突，请使用原 GitLab 账号的个人令牌。';
    else throw error;
  } finally {submitter.disabled=false;}
});
handle($('sync'),'click',async()=>{
  const state=await api(path+'/sync','POST',{});
  if(state.expired) bindingChanges.postMessage('expired');
  // A secondary source may have been revoked while its preview or task was open.
  location.reload();
});

function option(value,label) { return Object.assign(node('option',label),{value}); }
function queryScope() {
  return {branch:$('branch').value.trim(),mr:Number($('mr').value)||null,issue:Number($('issue').value)||null,business:$('business').value};
}
async function library() {
  const [folders,docs,manuals]=await Promise.all([api(path+'/folders'),api(path+'/documents'),api('/api/manuals')]);
  const folderOptions=()=>[option('','项目根目录'),...folders.map(f=>option(f,f))];
  $('uploadFolder').replaceChildren(...folderOptions());
  $('personalVersions').replaceChildren(...manuals.flatMap(m=>m.versions.filter(v=>v.status==='READY')
    .map(v=>option(m.id+'/'+v.number,m.filename+' · v'+v.number))));
  $('share').hidden=!$('personalVersions').options.length;
  $('documents').replaceChildren(...docs.map(doc=>{
    const li=node('li',doc.filename+' · v'+doc.version+' '), dest=node('select','');
    dest.setAttribute('aria-label',doc.filename+' 所在文件夹'); dest.append(...folderOptions());dest.value=doc.folder||'';
    handle(dest,'change',()=>api(path+'/documents/'+doc.id+'/folder','PUT',{name:dest.value}));
    li.append(dest,button('查看文档',async()=>preview(await api(path+'/documents/'+doc.id+'/versions/'+doc.version))));
    if(!doc.sharedPersonal) {
      const file=document.createElement('input');file.type='file';file.accept='.md,.markdown';file.hidden=true;
      handle(file,'change',async()=>{await uploadFile(file.files[0],path+'/documents/'+doc.id+'/versions');await library();});
      li.append(file,button('上传新版',()=>file.click()));
    }
    return li;
  }));
}
async function uploadFile(file,url,folder) {
  if(file.size>5*1024*1024) throw Object.assign(new Error(),{status:400});
  const text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer());
  return api(url,'POST',{filename:file.name,text,folder});
}
function preview(doc) {
  $('preview').replaceChildren(renderDoc(doc)); $('preview').scrollIntoView({block:'nearest'});
}
form('folderForm',async data=>{await api(path+'/folders','POST',data);$('folderForm').reset();await library();});
form('upload',async data=>{await uploadFile(data.file,path+'/documents',data.folder);$('upload').reset();await library();});
form('share',async data=>{
  const [manual,version]=data.version.split('/'); await api(path+'/shares','POST',{manual,version:Number(version),folder:$('uploadFolder').value});
  await library();
});
handle($('disconnect'),'click',async()=>{await api(path+'/connection','DELETE');location.reload();});
async function businessList(owner) {
  const rows=await api(path+'/businesses');
  $('business').replaceChildren(option('','全部业务'),...Array.from(new Set(rows.filter(b=>!b.excluded).map(b=>b.name)),name=>option(name,name)));
  for(const field of ['branch','mr','issue','business']) $(field).value=params.get(field)||'';
  await browse();
  if(!owner) return;
  $('businessEdits').replaceChildren(...rows.map(b=>{
    const row=node('div','模块 '+b.module+' '),name=node('input',''),exclude=node('input','');
    name.value=b.name;name.setAttribute('aria-label',b.module+' 业务名称');
    exclude.type='checkbox';exclude.checked=b.excluded;const label=node('label','排除公共目录');label.append(exclude);
    row.append(name,label,button('保存 '+b.module,async()=>{await api(path+'/businesses','PUT',{module:b.module,name:name.value,excluded:exclude.checked});await businessList(owner);}));
    return row;
  }));
}
async function browse() {
  const value=$('business').value;
  $('decisions').replaceChildren();
  if(!value) return;
  const docs=await api(path+'/decisions?business='+encodeURIComponent(value));
  $('decisions').replaceChildren(...docs.map(view=>{
    const li=node('li',view.document.ref.repository+' · '+view.status+' · '+view.business+' ');li.append(button(view.document.ref.path,()=>preview(view.document)));return li;
  }));
}
handle($('business'),'change',browse);
form('search',async data=>{
  const query=new URLSearchParams(new FormData($('search')));
  $('matches').replaceChildren();
  $('preview').replaceChildren();
  $('searchState').textContent='';
  for(const [key,value] of Object.entries(queryScope())) if(value) query.set(key,value);
  const found=await api(path+'/search?'+query);
  $('searchState').textContent=found.scope+' · 命中 '+found.matched+' / '+found.readable+' 份资料版本';
  $('matches').replaceChildren(...found.hits.map(hit=>{
    const li=node('li',hit.business+' · '+hit.passage+' ');
    const source=hit.repositoryId?hit.repository+(hit.mr?' !'+hit.mr:''):hit.repository==='shared'?'共享文档':'个人手册';
    li.append(button(source+' · '+hit.path+' · '+hit.version,async()=>{
      $('preview').replaceChildren();
      const doc=(await api(hit.href)).document;
      preview(doc);
      if(hit.repositoryId) $('preview').append(button('基于此来源提问',()=>{
        $('askRepository').value=hit.repositoryId;
        $('issue').value=doc.ref.kind==='ISSUE'?doc.ref.sourceNumber:'';
        $('mr').value=doc.ref.mr || '';
        $('ask').elements.question.focus();
      }));
    }));
    return li;
  }));
});

const taskLabels={DRAFT:'草稿',IN_PROGRESS:'进行中',COMPLETED:'已完成',CANCELLED:'已取消'};
function mergeEditor(form,task) {
  const fields=form.elements, list=form.querySelector('.mergeList');
  const picks=task?.mergeRequests?.slice() || [];
  if(task) {
    fields.issueRepositoryId.value=task.issueRepositoryId;
    fields.mrRepositoryId.value=task.issueRepositoryId;
    // Keep the original inline editor for an individual MR in the issue repository.
    if(task.target.mr) picks.length=0;
  }
  const suggestions=form.querySelector('.suggestions');
  let candidates=[],sequence=0;
  async function discover() {
    const current=++sequence;
    candidates=[];
    render();
    if(!fields.issue.value || !fields.issueRepositoryId.value) return;
    const query=new URLSearchParams({issue:fields.issue.value,issueRepositoryId:fields.issueRepositoryId.value});
    try {
      const found=await api(path+'/tasks/candidates?'+query);
      if(current===sequence) { candidates=found;render(); }
    } catch {
      if(current===sequence) suggestions.textContent='暂时无法推荐，可手动添加 MR。';
    }
  }
  function render() {
    suggestions.replaceChildren();
    for(const c of candidates) {
      if(Number(fields.mr.value)===c.mr && Number(fields.mrRepositoryId.value)===c.repositoryId) continue;
      if(picks.some(p=>p.repositoryId===c.repositoryId && p.mr===c.mr)) continue;
      const select=button('纳入 '+c.repository+' !'+c.mr,()=>{
        picks.push(c);render();form.dispatchEvent(new Event('input'));
      });
      select.type='button';
      if(!suggestions.childElementCount) suggestions.append(node('p','可能关联的 MR，选中后再保存草稿'));
      suggestions.append(select);
    }
    list.replaceChildren(...picks.map((pick,index)=>{
      const name=pick.repository+' !'+pick.mr, item=node('li',name+' ');
      const remove=button('移除 '+name,()=>{
        picks.splice(index,1);
        render();
        form.dispatchEvent(new Event('input'));
      });
      remove.type='button';
      item.append(remove);
      return item;
    }));
  }
  function add() {
    const mr=Number(fields.mr.value),repo=fields.mrRepositoryId.selectedOptions[0];
    if(!mr || !repo || !fields.mr.reportValidity()) throw {status:400};
    const repositoryId=Number(repo.value);
    if(!picks.some(p=>p.repositoryId===repositoryId && p.mr===mr))
      picks.push({repositoryId,repository:repo.textContent,mr});
    fields.mr.value='';
    render();
    form.dispatchEvent(new Event('input'));
  }
  render();
  handle(form.querySelector('.addMerge'),'click',add);
  fields.mr.addEventListener('input',render);
  fields.mrRepositoryId.addEventListener('change',render);
  fields.issue.addEventListener('input',discover);
  fields.issueRepositoryId.addEventListener('change',discover);
  if(task) discover();
  form.addEventListener('reset',()=>{sequence++;candidates=[];picks.length=0;render();});
  return ()=>{
    if(fields.mr.value) add();
    const issueRepositoryId=Number(fields.issueRepositoryId.value);
    if(!issueRepositoryId) throw {status:400};
    return {issue:Number(fields.issue.value),issueRepositoryId,mergeRequests:picks.map(({repositoryId,mr})=>({repositoryId,mr})),
      environment:fields.environment.value,configuration:fields.configuration.value,sha:fields.sha.value.trim()||null};
  };
}
function draftEditor(panel,task,url) {
  const editor=$('newTask').cloneNode(true);
  editor.removeAttribute('id');
  const fields=editor.elements;
  for(const name of ['issue','mr','environment','configuration']) fields[name].value=task.target[name]||'';
  fields.sha.value=task.sha||'';
  const taskFields=mergeEditor(editor,task);
  editor.querySelector('button[type=submit]').textContent='保存草稿';
  const version=task.draftVersion;
  const begin=button('确认并开始核对',async()=>{
    begin.disabled=true;
    try {
      const result=await api(url+'/start','POST',{version});
      await tasks();await openTask(task.id,result);
    } catch(error) {
      begin.disabled=false;
      if(error.status===409) {
        $('error').textContent='请检查草稿是否已更新，并补齐票据要求的合并请求后再开始。';
        return;
      }
      throw error;
    }
  });
  begin.disabled=!task.mergeRequests.length || !task.target.environment;
  const hint=node('p','保存修改后再确认。开始核对后，合并请求和目标环境将锁定。');
  editor.addEventListener('input',()=>{begin.disabled=true;});
  handle(editor,'submit',async()=>{
    const data=taskFields();
    const saved=await api(url+'/draft','PUT',{...data,version});
    await openTask(task.id,saved);
  });
  panel.append(editor,hint,begin);
}
async function tasks() {
  const all=await api(path+'/tasks');
  $('taskList').replaceChildren();
  $('taskHistory').replaceChildren();
  for(const t of all) {
    const li=node('li',t.owner+' · '+taskLabels[t.status]+' ');
    li.append(button('查看交付任务',()=>openTask(t.id)));
    const archived=t.status==='CANCELLED' || t.status==='COMPLETED';
    $(archived?'taskHistory':'taskList').append(li);
  }
  $('noTasks').hidden=!!$('taskList').childElementCount;
  $('archive').hidden=!$('taskHistory').childElementCount;
}
async function finishTask(id,url,data) {
  try {
    const result=await api(url,'POST',data);
    await tasks();await openTask(id,result);
  } catch(error) {
    if(error.status!==409) throw error;
    await tasks();await openTask(id);
    $('error').textContent='任务、权限或报告已更新，请重新加载页面，阅读最新完整报告后重新确认。';
  }
}
function cancellationForm(id,url) {
  const form=node('form',''), label=node('label','取消原因 ');
  const reason=node('input',''),submit=node('button','取消交付任务');
  reason.required=true;
  submit.disabled=true;
  reason.addEventListener('input',()=>{submit.disabled=!reason.value.trim();});
  label.append(reason);
  form.append(label,submit);
  handle(form,'submit',async()=>{
    if(!reason.value.trim()) return;
    submit.disabled=true;
    try {await finishTask(id,url+'/cancel',{reason:reason.value});}
    finally {submit.disabled=!reason.value.trim();}
  });
  return form;
}
function confirmationActions(panel,task,url) {
  const {revision,sha,versions}=task.snapshots.at(-1);
  const data={responsibilityVersion:task.responsibilityVersion,revision,...(versions?{versions}:{sha})};
  const read=button(task.read?'已阅读第 '+revision+' 次报告':'我已阅读最新完整报告',async()=>{
    read.disabled=true;
    try {await finishTask(task.id,url+'/read',data);}
    finally {read.disabled=!task.canRead;}
  });
  read.disabled=!task.canRead;
  const dialog=node('dialog','');
  dialog.setAttribute('aria-labelledby','confirmDelivery');
  dialog.style.maxWidth='min(36rem, 90vw)';
  dialog.style.overflowWrap='anywhere';
  const title=node('h2','确认完成交付');
  title.id='confirmDelivery';
  const {repository,issue,environment,configuration}=task.target;
  dialog.append(title,node('p',[repository+' 需求 #'+issue,'第 '+revision+' 次核对',environment,configuration].filter(Boolean).join(' · ')));
  for(const merge of task.mergeRequests) {
    const version=versions?.find(v=>v.repositoryId===merge.repositoryId && v.mr===merge.mr)?.sha || sha;
    dialog.append(node('p',merge.repository+' !'+merge.mr+' · '+version));
  }
  const submit=button('确认完成',async()=>{
    dialog.close();
    complete.disabled=true;
    try {await finishTask(task.id,url+'/complete',data);}
    finally {complete.disabled=!task.canComplete;}
  });
  dialog.append(node('p','确认后将封存本次核对范围、报告与负责人记录。此操作不执行部署。'),
    button('返回报告',()=>dialog.close()),submit);
  const complete=button('完成交付任务',()=>dialog.showModal());
  complete.disabled=!task.canComplete;
  panel.append(read,complete,dialog);
  if(!task.canComplete) panel.append(node('p','请先明确阅读最新完整报告，并核实批准、测试及版本。'));
}
async function openTask(id,created) {
  const panel=$('taskReport');
  panel.replaceChildren(node('p','正在核对交付任务…'));
  const url=path+'/tasks/'+id;
  let task;
  try {task=created || await api(url);}
  catch(error) {panel.replaceChildren(button('重新核对',()=>openTask(id)));throw error;}
  panel.replaceChildren();
  function sources(parent,list) {
    for(const ref of list) {
      const link=node('a',ref.quote);link.href=ref.url;parent.append(node('br',''),link);
    }
  }
  panel.append(node('h3',taskLabels[task.status]+' · '+task.owner),node('p',task.versionStatus));
  if(task.target) {
    const t=task.target;
    panel.append(node('p',[t.repository,'需求 #'+t.issue,task.mergeRequests.length?'':'待选择 MR',t.environment,t.configuration].filter(Boolean).join(' · ')));
  }
  panel.append(button('复制为新草稿',async()=>{
    const copy=await api(url+'/copy','POST',{});
    await tasks();await openTask(copy.id,copy);
  }));
  if(task.status!=='DRAFT' || task.owner!==account) for(const pick of task.mergeRequests) panel.append(node('p',pick.repository+' !'+pick.mr));
  if(task.status==='DRAFT') {
    if(!task.target) panel.append(node('p','当前没有可读的交付依据。'));
    else if(task.owner===account) draftEditor(panel,task,url);
    return;
  }
  panel.append(node('p','运行标识 '+task.runId));
  for(const e of task.history) panel.append(node('p',e.at+' · '+e.actor+' '+(e.from?'将 '+e.from+' 的任务':'')+e.action+' · '+e.assignee+(e.reason?' · 取消原因：'+e.reason:'')));
  if(!task.snapshots.length && !task.versionStatus) panel.append(node('p','当前没有可读的交付依据。'));
  for(const s of [...task.snapshots].reverse()) {
    const block=node('details','');block.open=s===task.snapshots.at(-1);
    block.append(node('summary',['第 '+s.revision+' 次核对',s.sha,s.environment,s.configuration].filter(Boolean).join(' · ')));
    const previous=task.snapshots[s.revision-2];
    for(const version of s.versions || []) {
      const same=m=>m.repositoryId===version.repositoryId && m.mr===version.mr;
      const prior=previous?.versions?.find(same);
      const change=prior && prior.sha!==version.sha ? prior.sha.slice(0,8)+' → ' : '';
      const merge=task.mergeRequests.find(same);
      block.append(node('p',merge.repository+' !'+merge.mr+' · '+change+version.sha.slice(0,8)));
    }
    block.append(node('p',s.release.length?'负责人已同意上线':'尚无可核实的上线决定'));
    sources(block,s.release);
    block.append(node('p',s.deployment.length?'已上线':'实际部署待确认'));sources(block,s.deployment);
    for(const item of s.items) {
      const row=node('article','');row.append(node('h4',item.scenario),
        node('p',[item.approval,item.implementation,item.test,item.todo].filter(Boolean).join(' · ')));
      sources(row,item.merges?.length?item.evidence.slice(0,1):item.evidence);
      if(item.integrationTest) {
        row.append(node('p','联调测试 · '+item.integrationTest));
        if(item.integration?.length) {
          row.append(node('h5','联调测试证据'));
          sources(row,item.integration);
        }
      }
      for(const m of item.merges || []) {
        row.append(node('h5',m.repository+' !'+m.mr+' · '+m.sha),
          node('p','MR 审批 · '+m.review+' · 实现 '+m.implementation+' · 测试 '+m.test));
        sources(row,m.evidence);
        for(const [title,refs] of [['讨论意见',m.discussions],['待审修改建议',m.suggestions]]) {
          if(refs.length) { row.append(node('p',title));sources(row,refs); }
        }
      }
      block.append(row);
    }
    panel.append(block);
  }
  if(task.status==='IN_PROGRESS') panel.append(button('重新核对',()=>openTask(id)));
  if(task.status==='IN_PROGRESS' && task.owner===account) {
    if(task.canRead || task.read) confirmationActions(panel,task,url);
    else panel.append(node('p','暂时无法查看完整报告，请核对权限与证据后重新核对。'));
  }
  if(task.canCancel) panel.append(cancellationForm(id,url));
  if(task.canTransfer) {
    const select=node('select','');select.setAttribute('aria-label','接手成员');
    for(const member of await api(path+'/members')) if(member.accepted && member.account!==task.owner) select.append(option(member.account,member.account));
    if(select.length) panel.append(select,button('转交任务',async()=>{const result=await api(url+'/transfer','POST',{account:select.value});await tasks();await openTask(id,result);}));
  }
}
const newTaskFields=mergeEditor($('newTask'));
form('newTask',async()=>{
  const t=await api(path+'/tasks/drafts','POST',newTaskFields());
  $('newTask').reset();
  await tasks();await openTask(t.id,t);
});
