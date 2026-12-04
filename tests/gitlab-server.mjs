// Synthetic GitLab REST responses for the shared API/browser acceptance scenario.
import {createServer} from 'node:http';
const first='a'.repeat(40), second='b'.repeat(40), code='c'.repeat(40);
const date=day=>'2026-04-'+String(day).padStart(2,'0')+'T02:00:00Z';
const revisions=[first,second,code].map((sha,i)=>({id:i+1,head_commit_sha:sha,created_at:date([1,4,11][i])}));
const notes=[{id:31,created_at:date(2),body:'approved this merge request'},
  {id:32,created_at:date(5),body:'approved this merge request'},
  {id:33,created_at:date(7),body:'unapproved this merge request'},
  {id:34,created_at:date(9),body:'approved this merge request'}].map(n=>({...n,system:true,author:{username:'lin'}}));
let denied=new Set();
createServer((req,res)=>{
  const url=new URL(req.url,'http://localhost');
  function send(value,status=200){res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(value));}
  if(url.pathname==='/health') return send({});
  if(url.pathname==='/deny' && req.method==='POST') {denied.add(url.searchParams.get('token'));return send({});}
  const token=req.headers['private-token'];
  if(!token || denied.has(token)) return send({},403);
  const p=decodeURIComponent(url.pathname).replace('/api/v4/projects/team/pay','');
  if(p==='') return send({id:21,path_with_namespace:'team/pay'});
  if(p==='/merge_requests') return send([{iid:1}]);
  const mr='/merge_requests/1';
  if(p===mr) return send({iid:1,sha:code});
  if(p===mr+'/versions')return send(revisions.toReversed());
  if(p.startsWith(mr+'/versions/'))return send({diffs:[{new_path:p.endsWith('3')?'Pay.java':'Spec.md'}]});
  if(p===mr+'/notes')return send(notes);
  if(p.startsWith(mr+'/notes/'))return send(notes.find(n=>n.id===Number(p.split('/').at(-1))));
  if(p===mr+'/approvals')return send({approved:true});
  if(p===mr+'/approval_state')return send({rules:[{name:'维护者',approvals_required:1,approved:true,approved_by:[{username:'lin'}]}]});
  if(p==='/repository/files/Spec.md'){
    const old=url.searchParams.get('ref')===first;
    return send({blob_id:(old?'d':'e').repeat(40),content:Buffer.from('正式环境支付失败后最多重试 '+(old?'3':'5')+' 次。').toString('base64')});
  }
  send({},404);
}).listen(18083,'127.0.0.1');
