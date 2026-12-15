// Synthetic GitLab REST responses for the shared API/browser acceptance scenario.
import {deliveryCase} from './gitlab-delivery-case.mjs';
import {teamCase} from './gitlab-team-case.mjs';
import {createServer} from 'node:http';
const first='a'.repeat(40), second='b'.repeat(40), code='c'.repeat(40);
const date=day=>'2026-04-'+String(day).padStart(2,'0')+'T02:00:00Z';
const revisions=[first,second,code].map((sha,i)=>({id:i+1,head_commit_sha:sha,created_at:date([1,4,11][i])}));
const notes=[{id:31,created_at:date(2),body:'approved this merge request'},
  {id:32,created_at:date(5),body:'approved this merge request'},
  {id:33,created_at:date(7),body:'unapproved this merge request'},
  {id:34,created_at:date(9),body:'approved this merge request'}].map(n=>({...n,system:true,author:{username:'lin'}}));
const denied=new Set(), recovered=new Set(), hiddenRules=new Set();
const replaced=new Set();
const repositories=new Map([['team/pay',21],['team/collab',12]]);
const slowReads=new Set(), heldIssues=new Set(), readingIssues=new Set();
createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  function send(value,status=200){res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(value));}
  if(url.pathname==='/health') return send({});
  if(url.pathname==='/replace') {replaced.add(url.searchParams.get('token'));return send({});}
  if(url.pathname==='/deny' && req.method==='POST') {denied.add(url.searchParams.get('token'));return send({});}
  if(url.pathname==='/add-note' && req.method==='POST') {recovered.add(url.searchParams.get('token'));return send({});}
  if(url.pathname==='/hide-rules' && req.method==='POST') {hiddenRules.add(url.searchParams.get('token'));return send({});}
  if(url.pathname==='/delay-next-file' && req.method==='POST') {slowReads.add(url.searchParams.get('token'));return send({});}
  if(url.pathname==='/hold-task-tool') {
    const token=url.searchParams.get('token');
    if(req.method==='PUT') heldIssues.add(token);
    if(req.method==='DELETE') heldIssues.delete(token);
    return send({reading:readingIssues.has(token)});
  }
  const token=req.headers['private-token'];
  if(url.pathname.includes('/repository/files/') && slowReads.delete(token))
    await new Promise(resolve=>setTimeout(resolve,1800));
  const visibleNotes=recovered.has(token)?[...notes,{id:35,created_at:date(12),body:'approved this merge request',system:true,author:{username:'mei'}}]:notes;
  if(url.pathname==='/delivery-stage' && req.method==='POST'){deliveryCase(url,'',send);return;}
  if(!token || denied.has(token)) return send({},403);
  if((url.pathname.endsWith('/issues/17') || url.pathname.endsWith('/merge_requests')) && heldIssues.has(token)){
    readingIssues.add(token);
    while(heldIssues.has(token) && !res.destroyed) await new Promise(resolve=>setTimeout(resolve,30));
    readingIssues.delete(token);
    if(res.destroyed) return;
  }
  const match=url.pathname.match(/^\/api\/v4\/projects\/([^/]+)/);
  if(match) {
    const key=decodeURIComponent(match[1]);
    if(/^\d+$/.test(key)) {
      const path=[...repositories].find(([,id])=>id===Number(key))?.[0];
      if(!path || replaced.has(token)) return send({},404);
      url.pathname=url.pathname.replace('/projects/'+key,'/projects/'+encodeURIComponent(path));
    } else if(key.startsWith('delivery/') && match[0]===url.pathname) {
      if(!repositories.has(key)) repositories.set(key,100+repositories.size);
      return send({id:repositories.get(key),path_with_namespace:key});
    }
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
