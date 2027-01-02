// Synthetic GitLab REST responses for the shared API/browser acceptance scenario.
import {deliveryCase} from './gitlab-delivery-case.mjs';
import {teamCase} from './gitlab-team-case.mjs';
import {createServer} from 'node:http';
import {createHash,randomUUID} from 'node:crypto';
const todoStates = new Map()
const deepReads = new Map()
const toolReads = []
const selectedReads = []
const handoffReads = []
const historyCalls=new Map();
const failures=new Set(),revoked=new Set(),updates=new Set();
const heldRepositories=new Set(),readingRepositories=new Set();
const grants=new Map(), integrationNotes=new Map(), delayedNotes=new Map();
const first='a'.repeat(40), second='b'.repeat(40), code='c'.repeat(40);
const date=day=>'2026-04-'+String(day).padStart(2,'0')+'T02:00:00Z';
const revisions=[first,second,code].map((sha,i)=>({id:i+1,head_commit_sha:sha,created_at:date([1,4,11][i])}));
const notes=[{id:31,created_at:date(2),body:'approved this merge request'},
  {id:32,created_at:date(5),body:'approved this merge request'},
  {id:33,created_at:date(7),body:'unapproved this merge request'},
  {id:34,created_at:date(9),body:'approved this merge request'}].map(n=>({...n,system:true,author:{username:'lin'}}));
const denied=new Set(), recovered=new Set(), hiddenRules=new Set();
const hiddenTrees=new Set(), replaced=new Set(), hiddenMrs=new Set(), offline=new Set();
// The recovery drill restarts the GitLab fixture with each restored database.
const repositories=new Map([['team/pay',21],['team/collab',12],['team/frontend',31],['team/docs',32],['team/hidden',33],
  ['delivery/recovery',105]]);
const readingFiles=new Set(), slowReads=new Set(), heldIssues=new Set(), readingIssues=new Set();
createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  function send(value,status=200){res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(value));}
  if (url.pathname === '/todo-state') {
    let body = ''
    for await (const chunk of req) body += chunk
    todoStates.set(url.searchParams.get('key'), JSON.parse(body))
    return send({})
  }
  if(url.pathname==='/integration') {
    let body=''; for await(const chunk of req) body+=chunk;
    const rows=JSON.parse(body).map((result,index)=>({id:101+index,body:'交付测试\n'+JSON.stringify(result)}));
    const target=url.searchParams.has('duringReview')?delayedNotes:integrationNotes;
    target.set(Number(url.searchParams.get('user')),rows);
    return send({});
  }
  if (url.pathname === '/deep') {
    const key = url.searchParams.get('token')
    if (req.method === 'PUT') deepReads.set(key, { held: true, reads: [], fixture: url.searchParams.get('fixture') })
    if (req.method === 'DELETE') deepReads.get(key).held = false
    return send(deepReads.get(key))
  }
  if(url.pathname==='/health') return send({});
  if(url.pathname==='/offline') {
    if(req.method==='DELETE') offline.delete(url.searchParams.get('token')); else offline.add(url.searchParams.get('token'));
    return send({});
  }
  if(url.pathname==='/hide-mr') {
    const token=url.searchParams.get('token');
    if(req.method==='DELETE') hiddenMrs.delete(token); else hiddenMrs.add(token);
    return send({});
  }
  if(url.pathname==='/hide-tree') {hiddenTrees.add(url.searchParams.get('token'));return send({});}
  if(url.pathname.endsWith('/repository/tree') && hiddenTrees.has(req.headers['private-token'])) return send({},403);
  if(url.pathname==='/replace') {replaced.add(url.searchParams.get('token'));return send({});}
  if(url.pathname==='/deny') {
    if(req.method==='DELETE') denied.delete(url.searchParams.get('token')); else denied.add(url.searchParams.get('token'));
    return send({});
  }
  if(url.pathname==='/add-note' && req.method==='POST') {recovered.add(url.searchParams.get('token'));return send({});}
  if(url.pathname==='/hide-rules' && req.method==='POST') {hiddenRules.add(url.searchParams.get('token'));return send({});}
  if(url.pathname==='/delay-next-file' && req.method==='POST') {slowReads.add(url.searchParams.get('token'));return send({});}
  if(url.pathname==='/hold-repository') {
    const key=url.searchParams.get('key');
    if(req.method==='PUT') heldRepositories.add(key);
    if(req.method==='DELETE') heldRepositories.delete(key);
    return send({reading:readingRepositories.has(key)});
  }
  if(url.pathname==='/hold-task-tool') {
    const token=url.searchParams.get('token');
    if(req.method==='PUT') heldIssues.add(token);
    if(req.method==='DELETE') heldIssues.delete(token);
    return send({reading:readingIssues.has(token)});
  }
  if(url.pathname==='/oauth/authorize'){
    const q=url.searchParams,callback=new URL(q.get('redirect_uri'));
    if(q.get('scope')!=='read_api' || q.get('client_id')!=='test-client' || q.get('code_challenge_method')!=='S256') return send({},400);
    const code=randomUUID();
    grants.set(code,{challenge:q.get('code_challenge'),id:Number(q.get('test_user')||101)});
    callback.searchParams.set('state',q.get('state'));
    callback.searchParams.set('code',code);
    res.writeHead(200,{'content-type':'text/html;charset=utf-8'}).end('<a href="'+callback+'">同意授权</a>');
    return;
  }
  if(url.pathname==='/oauth/token'){
    let body=''; for await(const chunk of req) body+=chunk;
    const q=new URLSearchParams(body),grant=grants.get(q.get('code'));
    if(q.get('grant_type')==='refresh_token') {
      if(q.get('client_id')!=='test-client' || q.get('client_secret')!=='test-client-secret' ||
          !['refresh-secret-706','refresh-secret-709'].includes(q.get('refresh_token'))) return send({error:'invalid_grant'},400);
      const original='oauth-secret-'+q.get('refresh_token').split('-').at(-1);
      denied.add(original);
      return send({access_token:original+'-renewed',token_type:'Bearer',scope:'read_api',expires_in:7200,refresh_token:'rotated'});
    }
    if(!grant || q.get('client_secret')!=='test-client-secret' || q.get('grant_type')!=='authorization_code' ||
        grant.challenge!==createHash('sha256').update(q.get('code_verifier')||'').digest('base64url')) return send({},400);
    grants.delete(q.get('code'));
    return send({access_token:'oauth-secret-'+grant.id,token_type:'Bearer',scope:'read_api',expires_in:grant.id===304?0:[706,707,709].includes(grant.id)?3:7200,refresh_token:'refresh-secret-'+grant.id});
  }
  const bearer=req.headers.authorization?.match(/^Bearer (oauth-secret-(\d+)(?:-renewed)?)$/);
  const token=bearer?.[1] || req.headers['private-token'];
  if(token==='oauth-secret-709' && url.pathname.endsWith('/merge_requests')) {
    await new Promise(resolve=>setTimeout(resolve,3100));
    return send({},401);
  }
  if(denied.has(token)) return send({},401);
  if(offline.has(token)) return send({},503);
  if(url.pathname==='/selection-reads') return send(selectedReads.splice(0))
  if(url.pathname==='/question-tool-reads') return send(toolReads.splice(0))
  if(token==='pat-9824') toolReads.push({ method: req.method, path: url.pathname })
  if(url.pathname==='/handoff-reads') return send(handoffReads.splice(0))
  if(token==='pat-9842') handoffReads.push(url.pathname + url.search)
  if(token==='pat-9823') selectedReads.push(url.pathname + url.search)
  const pat=token?.match(/^pat-(\d+)(-write|-unknown|-mismatch|-fraction|-alt)?$/);
  // Existing project-scoped fixtures represent different read-only users.
  const legacy=token && /^(?:[0-9a-f-]{36}$|full|limited|task-|private-)/.test(token);
  const userId=legacy?1000+createHash('sha256').update(token).digest().readUInt32BE():Number(bearer?.[2] || pat?.[1]);
  if(url.pathname==='/api/v4/user') {
    if(!userId) return send({},401);
    return send(pat?.[2]==='-unknown'?{username:'reader'+userId}:{id:userId,username:'reader'+userId});
  }
  if(url.pathname==='/api/v4/personal_access_tokens/self') return pat || legacy?send({
    user_id:userId+(pat?.[2]==='-mismatch'?1:pat?.[2]==='-fraction'?0.5:0),active:true,revoked:false,
    scopes:pat?.[2]==='-write'?['read_api','api']:['read_api']
  }):send({},401);
  if(url.pathname==='/file-state') return send({reading:readingFiles.has(url.searchParams.get('token'))});
  if(url.pathname.includes('/repository/files/') && slowReads.delete(token)) {
    readingFiles.add(token);
    await new Promise(resolve=>setTimeout(resolve,1800));
    readingFiles.delete(token);
  }
  const visibleNotes=recovered.has(token)?[...notes,{id:35,created_at:date(12),body:'approved this merge request',system:true,author:{username:'mei'}}]:notes;
  if(url.pathname==='/delivery-stage' && req.method==='POST'){deliveryCase(url,'',send);return;}
  if(token==='oauth-secret-401' || hiddenMrs.has(token) && url.pathname.endsWith('/merge_requests/8')) return send({},403);
  if(url.pathname==='/history-calls') return send(historyCalls.get(Number(url.searchParams.get('user'))) || {access:0,lists:0});
  if(!token && url.pathname!=='/source-state') return send({},403);
  if((url.pathname.endsWith('/issues/17') || url.pathname.endsWith('/merge_requests')) && heldIssues.has(token)
      && (token!=='pat-958' || url.searchParams.has('iids[]'))){
    readingIssues.add(token);
    while(heldIssues.has(token) && !res.destroyed) await new Promise(resolve=>setTimeout(resolve,30));
    readingIssues.delete(token);
    if(res.destroyed) return;
  }
  if(url.pathname==='/source-state') {
    const key=url.searchParams.get('user')+'/'+url.searchParams.get('repo');
    const set={fail:failures,revoke:revoked,update:updates}[url.searchParams.get('mode')];
    if(req.method==='DELETE') set.delete(key); else set.add(key);
    return send({});
  }
  if (url.pathname === '/api/v4/todos' && userId === 4304) {
    const id = Number(url.searchParams.get('project_id'))
    const row = { id: 87, project: { id }, state: 'pending', target_type: 'MergeRequest',
      target: { id: id * 100 + 1, project_id: id, iid: 12 },
      action_name: id === 31 ? 'review_requested' : 'review_changes_requested' }
    return send(todoStates.get(userId + '/' + id)?.done ? [] : [row, row])
  }
  const visibleProjects=new Map(repositories);
  if(updates.has(userId+'/rename')) {
    visibleProjects.delete('team/frontend');
    visibleProjects.set('team/renamed',31);
  }
  if(updates.has(userId+'/replacement')) visibleProjects.set('team/frontend',41);
  const allowed=path=>!revoked.has(userId+'/'+visibleProjects.get(path)) && ([802,803].includes(userId)?path==='team/frontend':path!=='team/hidden');
  if(url.pathname==='/api/v4/projects') return send([...visibleProjects]
    .filter(([path])=>allowed(path) && path.startsWith('team/'))
    .map(([path_with_namespace,id])=>({id,path_with_namespace})));
  const match=url.pathname.match(/^\/api\/v4\/projects\/([^/]+)/);
  if(match) {
    const key=decodeURIComponent(match[1]);
    if(/^\d+$/.test(key)) {
      const path=[...visibleProjects].find(([,id])=>id===Number(key))?.[0];
      if(!path || replaced.has(token)) return send({},404);
      if(path.startsWith('delivery/') && match[0]===url.pathname) return send({id:Number(key),path_with_namespace:path});
      url.pathname=url.pathname.replace('/projects/'+key,'/projects/'+encodeURIComponent(path));
    } else if(key.startsWith('delivery/') && match[0]===url.pathname) {
      if(!repositories.has(key)) repositories.set(key,100+repositories.size);
      return send({id:repositories.get(key),path_with_namespace:key});
    }
  }
  const projectPath=decodeURIComponent(url.pathname.split('/')[4] || '');
  if (userId === 9929 && updates.has('9929/timeout') && url.pathname.endsWith('/repository/tree')) return send({}, 504)
  if(match && !allowed(projectPath)) return send({},403);
  if((userId === 4101 || (userId >= 25001 && userId <= 25011) || [9901,9902,9911,9912,9913,9914,9915,9916,9908,928,56001,4301,4302,4303,4304,4305,4306,4307,919,921,922,923,924,925,926,9836,9837,9838,9839,9842,9843,9844,9823,9824,9825,9826,971,972,975,976,981,982,983,984].includes(userId) || (userId>=901 && userId<=909) || (userId>=930 && userId<=969)) && match) {
    const id=visibleProjects.get(projectPath),key=userId+'/'+id;
    const path=decodeURIComponent(url.pathname).slice(('/api/v4/projects/'+projectPath).length);
    if(userId===9908 || userId===928) {
      const counts=historyCalls.get(userId) || {access:0,lists:0};
      historyCalls.set(userId,counts);
      if(!path) counts.access++;
      if(path==='/merge_requests') {
        counts.lists++;
        if(userId===9908) return send({},503);
      }
    }
    const run = deepReads.get(token)
    if (run && id === 21) {
      if (path === '/issues/52') {
        run.reads.push('issue')
        return send({ iid: 52, id: 57, project_id: 21, updated_at: date(1),
          title: '支付', description: '- [ ] 联调失败后最多重试 5 次。' + ({
            mismatch: '（MR：team/pay!53）',
            dependency: '（MR：team/pay!52）（依赖：退款。）\n- [ ] 退款。（MR：team/pay!53）',
            conflict: '（MR：team/pay!52）',
          }[run.fixture] ?? '') })
      }
      if (run.fixture === 'conflict' && path === '/jobs/4/artifacts/delivery-tests.json') {
        const row = { scenario: '联调失败后最多重试 5 次。', sha: code, environment: 'production' }
        return send([...Array.from({ length: 12 }, (_, i) => ({ ...row, result: 'fail', observation: String(i) })),
          { ...row, result: 'pass' }])
      }
      if (path === '/merge_requests/52') {
        run.reads.push('mr')
        while (run.held && !res.destroyed) await new Promise(resolve => setTimeout(resolve, 20))
        if (userId === 25004) return send({}, 503)
        if (userId === 25006) return send({}, 504)
        return send({ iid: 52, sha: code, source_branch: 'pay' })
      }
      if (path === '/pipelines') {
        run.reads.push('tests-' + url.searchParams.get('sha'))
        if (userId === 25007) res.setHeader('x-next-page', '2')
        return send([{ id: 1, sha: second }, { id: 3, sha: code }])
      }
      if (path.startsWith('/pipelines/') || path.startsWith('/jobs/')) run.reads.push(path)
    }
    const sha=id===31 || id===41?first:second;
    const iid={31:35,21:86,12:23}[id];
    const issue={iid:12,id:id*100,updated_at:date(1),title:'发布',description:'发布验收 '+id};
    if (userId >= 4301 && userId <= 4307) {
      if (path === '/merge_requests/12') return send({
        project_id: id, target_project_id: id, iid: 12, sha, id: id * 100 + 1,
        updated_at: date(1), state: 'opened', title: '支付变更 ' + id,
        reviewers: [{ id: 4304 }], author: { id: id === 21 ? 4304 : 4301 }
      })
      Object.assign(issue, { project_id: id, title: '核对发布 ' + id, state: 'opened',
        assignees: [{ id: [4302, 4306].includes(userId) ? 4301 : userId, username: 'reader4302' }], author: { id: 4302 },
        ...todoStates.get(key) })
    }
    if(!path && updates.has(userId+'/metadata-offline-'+id)) return send({},503);
    if(!path) return send({id,path_with_namespace:projectPath});
    // Pause only the first MR read. A concurrent synchronization must still be able to read it.
    const gate=key+'/merge';
    if(path.startsWith('/merge_requests/12') && heldRepositories.has(gate) && !readingRepositories.has(gate)) {
      readingRepositories.add(gate);
      try {
        while(heldRepositories.has(gate) && !res.destroyed) await new Promise(resolve=>setTimeout(resolve,20));
      } finally { readingRepositories.delete(gate); }
      if(res.destroyed) return;
    }
    if(path==='/repository/tree' && heldRepositories.has(key)) {
      readingRepositories.add(key);
      while(heldRepositories.has(key) && !res.destroyed) await new Promise(resolve=>setTimeout(resolve,20));
      readingRepositories.delete(key);
      if(res.destroyed) return;
    }
    if(path==='/repository/tree') return send([{type:'tree',name:'payments'}]);
    if(userId>=940 && ![9823,9825,9842,9843,9844].includes(userId) || [907,908,931,935,936].includes(userId)) {
      const single=(userId===931?'无需联调，':'')+'生产环境失败后最多重试 5 次。',joint='联调失败后最多重试 5 次。';
      if(id===32 && path.startsWith('/issues/12/notes')) {
        const rows=integrationNotes.get(userId)||[];
        if(path.endsWith('/notes')) return send(rows);
        const row=rows.find(r=>path.endsWith('/'+r.id));
        return send(row||{},row?200:404);
      }
      // 971/972 supply integration records through the issue, never via the default CI fixture.
      if([971,9824,9826].includes(userId) && id===31 && path.startsWith('/deployments')) {
        const deploy={id:73,iid:4,sha,status:'success',environment:{id:9,name:'production'}};
        return send(path==='/deployments'?[deploy]:deploy);
      }
      const pair=(userId>=940 && ![971,972].includes(userId)) || [935,936].includes(userId);
      const revised=pair && id===21 && updates.has(key);
      const req=pair?[single,joint]:[single,joint,'退款重试 2 次。','写入审计记录。','等待复核。'];
      const jointScope=updates.has(userId+'/explicit')?'（MR：team/frontend!12、team/pay!12）':'';
      const singleScope=updates.has(userId+'/branches')?'':'（MR：team/frontend!12）';
      const body=req.map(r=>'- [ ] '+r+(r===single?singleScope:r===joint?jointScope:'')).join('\n')+(pair?'':'\n- [ ] 保存记录。（依赖：等待复核。）');
      Object.assign(issue,{project_id:id,description:body});
      const mr='/merge_requests/12';
      const note={id:38,body:'讨论意见：再确认一次',created_at:date(2),author:{username:'yan'}};
      const suggestion={...note,id:39,body:'修改建议：'+single+' 改成 7 次'};
      if(path===mr) return send({iid:12,sha:updates.has(key)?code:sha,source_branch:'release-'+id,description:id===31?single+'\n'+joint:''});
      if(path===mr+'/closes_issues') return send([issue]);
      if(id===31 && userId===908 && path===mr+'/approval_state') return send({rules:[]});
      if(id===21 && updates.has(userId+'/no-rules') && path===mr+'/approval_state') return send({rules:[]});
      if(id===21 && updates.has(userId+'/withdraw-pay') && path===mr+'/approvals') return send({approved:false,approved_by:[]});
      if(id===31 && updates.has(userId+'/withdraw') && path===mr+'/approval_state')
        return send({rules:[{name:'维护者',approvals_required:1,approved:false,approved_by:[]}]});
      if(path===mr+'/approval_state') return send({rules:[{name:'维护者',approvals_required:1,
        approved:id!==21 || pair && !updates.has(userId+'/pending'),approved_by:[{username:'reviewer'+id}]}]});
      if(path===mr+'/notes') return send([revised?notes[1]:notes[0],note,suggestion]);
      if(path===mr+'/notes/38') {
        if(id===21 && delayedNotes.has(userId)) {
          integrationNotes.set(userId,delayedNotes.get(userId));
          delayedNotes.delete(userId);
        }
        if(id===21 && updates.delete(userId+'/concurrent')) updates.add(userId+'/31');
        if(id===21 && updates.delete(userId+'/concurrent-review')) updates.add(userId+'/withdraw');
        return send(note);
      }
      if(path===mr+'/notes/39') return send(suggestion);
      if(path.includes('/versions/')) return send({diffs:id===32?[{new_path:'Spec.md'}]:
        [...pair && (id===31 || updates.has(userId+'/branches'))?[{new_path:'Spec.md'}]:[],{new_path:'payments/Retry.java',diff:'@@ -0,0 +1 @@\n+return retries < 5;\n+return refunds < 4;'}]});
      if(path.endsWith('/repository/files/Spec.md')) return send({blob_id:sha,
        content:Buffer.from([...req.slice(0,4),'保存记录。'].join('\n')).toString('base64')});
      if(revised && path==='/pipelines') return send([{id:3,sha:code}]);
      if(path==='/pipelines/3/jobs') return send([{id:4,commit:{id:code},artifacts_file:{filename:'report.zip'}}]);
      if(path==='/jobs/4/artifacts/delivery-tests.json') return send([{scenario:joint,sha:code,environment:'production',result:'pass'}]);
      if(path==='/pipelines') return send([{id:1,sha}]);
      if(path==='/pipelines/1/jobs') return send([{id:2,commit:{id:sha},artifacts_file:{filename:'report.zip'}}]);
      if(path==='/jobs/2/artifacts/delivery-tests.json') {
        if(id===31 && revoked.has(userId+'/artifact')) return send({},403);
        const results=[single,joint].map(scenario=>({scenario,sha,environment:'production',configuration:[931,971,972].includes(userId)?'blue':'',result:'pass'}));
        if(pair && id===31 && !updates.has(key)) results.push({...results[1],versions:[
          {repositoryId:31,mr:12,sha:first},{repositoryId:21,mr:12,sha:second}
        ]});
        return send(results);
      }
    }
    if(path==='/issues') return send([issue]);
    if(path==='/issues/12' && revoked.has(userId+'/issue-'+id)) return send({},403);
    if(path==='/issues/12') return send(issue);
    if(failures.has(key)) return send({},503);
    if(userId===906) {
      if(path==='/issues/12/related_merge_requests' && id===32) return send([{target_project_id:31,iid:35},{target_project_id:33,iid:56}]);
      if(path==='/merge_requests') return send([{iid:12},...iid?[{iid}]:[]]);
      if(path==='/merge_requests/'+iid+'/closes_issues') return send([{project_id:id===31?32:id,iid:12}]);
      if(path==='/merge_requests/'+iid) return send({iid,sha,description:id===12 && !updates.has(key)?'Closes #12 and other/team/docs#12 or team/docs#123':'See team/docs#12'});
    }
    if(path==='/merge_requests' && userId===959 && id===31)
      return send([{iid:12,sha:updates.has(key)?code:sha,has_conflicts:updates.has(key),
        detailed_merge_status:updates.has(key)?'conflict':'checking'}]);
    const materialMr=[9823,9825,9842,9843,9844].includes(userId)?128:12;
    if(path==='/merge_requests') return send([{iid:materialMr}]);
    const head=updates.has(key)?code:sha;
    if(path==='/merge_requests/'+iid) return send({iid,sha});
    if(path==='/merge_requests/'+materialMr && revoked.has(userId+'/mr-'+id)) return send({},403);
    if(path==='/merge_requests/'+materialMr) return send({iid:materialMr,sha:head,
      ...[9842,9843,9844].includes(userId)?{title:'支付重试'}:{},source_branch:'release-'+id});
    if(path.endsWith('/versions')) return send([{id:1,created_at:date(1),head_commit_sha:sha},
      ...head===code?[{id:2,created_at:date(4),head_commit_sha:head}]:[]]);
    if(path.includes('/versions/')) return send({diffs:[{new_path:'payments/main.js'},{new_path:'Spec.md'}]});
    if(userId===909 && id===31) {
      const change={...notes[0],system:false,id:52,body:'修改建议：正式环境支付失败后最多重试 42 次。'};
      if(path.endsWith('/notes')) return send([notes[0],change]);
      if(path.endsWith('/notes/52')) return send(change);
    }
    if(path.endsWith('/notes')) return send([notes[0]]);
    if(path.endsWith('/notes/31') && revoked.has(userId+'/note-'+id)) return send({},403);
    if(path.endsWith('/notes/31')) return send(notes[0]);
    if(userId===925 && id===21 && path.endsWith('/approvals') && updates.has(userId+'/withdraw-pay'))
      return send({approved:false,approved_by:[]});
    if(path.endsWith('/approvals')) return send({approved:true});
    if(path.endsWith('/repository/files/Spec.md') && revoked.has(userId+'/file-'+id)) return send({},403);
    if(path.endsWith('/repository/files/Spec.md')) return send({blob_id:url.searchParams.get('ref'),
      content:Buffer.from('正式环境支付失败后最多重试 '+id+' 次。').toString('base64')});
    return send({},404);
  }
  if(match && url.pathname.endsWith('/repository/tree') && projectPath!=='team/collab') return send([]);
  if(['team/docs','team/frontend'].includes(projectPath)) {
    if(url.pathname.endsWith('/issues') || url.pathname.endsWith('/merge_requests')) return send([]);
    return send({id:repositories.get(projectPath),path_with_namespace:projectPath});
  }
  if(deliveryCase(url,token,send)) return;
  if(teamCase(req,url,token,send)) return;
  const p=decodeURIComponent(url.pathname).replace('/api/v4/projects/team/pay','');
  if(p==='') return send({id:replaced.has(token)?22:21,path_with_namespace:'team/pay'});
  if(p==='/issues/51') return send({iid:51,description:'- [ ] 正式环境支付失败后最多重试 5 次。'});
  if(p==='/merge_requests') return send([{iid:1}]);
  const mr='/merge_requests/1';
  if(p===mr) return send({iid:1,sha:code});
  if(p===mr+'/versions')return send(revisions.toReversed());
  if(p.startsWith(mr+'/versions/'))return send({diffs:[{new_path:p.endsWith('3')?'Pay.java':'Spec.md'}]});
  if(p===mr+'/notes')return send(visibleNotes);
  if(p.startsWith(mr+'/notes/'))return send(visibleNotes.find(n=>n.id===Number(p.split('/').at(-1))));
  if(p===mr+'/approvals')return send({approved:true});
  if(p===mr+'/approval_state' && hiddenRules.has(token))return send({},403);
  if(p===mr+'/approval_state')return send({rules:[{name:'维护者',approvals_required:1,approved:true,approved_by:[{username:'lin'}]}]});
  if(p==='/repository/files/Spec.md'){
    const old=url.searchParams.get('ref')===first;
    return send({blob_id:(old?'d':'e').repeat(40),content:Buffer.from('正式环境支付失败后最多重试 '+(old?'3':'5')+' 次。').toString('base64')});
  }
  send({},404);
}).listen(18173,'127.0.0.1');
