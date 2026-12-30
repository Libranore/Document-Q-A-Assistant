// The fixture advances a single repository timeline for both API and browser sessions.
const advanceDuringReview=new Set();
const changes=new Map(),corrections=new Map();
export const scenario='生产环境失败后最多重试 5 次。';
export const current='c'.repeat(40),next='d'.repeat(40);
export function deliveryCase(url,token,send,{hideMr,hideIssue}={}){
  if(url.pathname==='/delivery-stage'){
    const repo=url.searchParams.get('repo');
    const requested=url.searchParams.get('stage');
    if(requested==='advance-during-review') advanceDuringReview.add(repo);
    changes.set(repo,requested==='advance-during-review'?'passed':requested);corrections.set(repo,url.searchParams.get('corrects'));send({});return true;
  }
  const match=decodeURIComponent(url.pathname).match(/^\/api\/v4\/projects\/(delivery\/[a-z0-9-]+)(.*)$/);
  if(!match) return false;
  const [,repo,p]=match,stage=changes.get(repo)||'initial',limited=token.startsWith('limited');
  if(stage==='new-head' && p==='/merge_requests/8') changes.set(repo,'new');
  const sha=changes.get(repo)==='new'?next:current;
  const batch=repo.startsWith('delivery/duty-batch-');
  const second=batch && /^\/(issues\/18|merge_requests\/9)(\/|$)/.test(p);
  const prod='production', ticket=second?18:17, iid=second?9:8, mr='/merge_requests/'+iid;
  const requested=url.searchParams.getAll('iids[]').map(Number);
  const selected=id=>!requested.length || requested.includes(id);
  const spec='验收要求.md',code='payments/Retry.java';
  const mixed=repo.includes('mixed');
  const partial=repo.includes('partial');
  const required=repo.includes('tracefault')?scenario+'仅供故障演练。':scenario;
  const desc='- [ ] '+required+(partial?'\n- [ ] 退款最多重试 2 次。\n- [ ] 写入审计记录。':'')+(mixed?'\n- [ ] 发送通知。\n- [ ] 保存记录。（依赖：发送通知。）':'');
  const issue={iid:ticket,id:ticket,project_id:12,description:desc,title:'发布验收',updated_at:'2026-03-01T00:00:00Z',assignees:[{username:'lead'}]};
  const note=(id,body)=>({id,body,author:{username:'lead'},created_at:'2026-03-02T00:00:00Z'});
  const manual=note(12,'交付测试\n'+JSON.stringify({sha:current,environment:prod,scenario,result:'pass'}));
  const notes=[note(11,'今晚先上线，明天补测。')];
  if(stage==='alternative') notes.push(manual);
  const jobs=stage==='explained'?[81,82,83]:stage==='conflict'?[81,82]:stage==='failed'?[81]:stage==='new' && repo.includes('reviewed')?[84]:stage==='passed'?[82]:[80];
  const file={blob_id:'a'.repeat(40),content:Buffer.from((repo.includes('wrongheading')?'# 沙箱\n':'')+required+'\n保存记录。'+(partial?'\n退款最多重试 2 次。\n写入审计记录。':'')).toString('base64')};
  const versions=[{id:1,head_commit_sha:current,created_at:'2026-03-01T00:00:00Z'}];
  if(sha===next) versions.push({id:2,head_commit_sha:next,created_at:'2026-03-03T00:00:00Z'});
  if(p==='')send({id:12,path_with_namespace:repo});
  else if(p==='/merge_requests')send((batch?[8,9]:[8]).filter(id=>selected(id) && !(id===8 && hideMr)).map(iid=>({iid,sha})));
  else if(p===mr)send({iid,sha,source_branch:'release',target_branch:'main',author:{username:'lead'}});
  else if(p===mr+'/versions')send(versions);
  else if(p.startsWith(mr+'/versions/'))send({diffs:[{new_path:spec},{new_path:code,diff:'@@ -0,0 +1 @@\n+return retries < 5;'+(partial?'\n+return refunds < 4;':'')}]});
  else if(p===mr+'/notes')send([]);
  else if(p===mr+'/approval_state')send({rules:[{name:'维护者',approvals_required:1,approved:true,approved_by:[{username:'lead'}]}]});
  else if(p===mr+'/closes_issues')send([issue]);
  else if(p==='/repository/files/'+spec)send(file);
  else if(p==='/issues')send((batch?[17,18]:[17]).filter(id=>selected(id) && !(id===17 && hideIssue)).map(iid=>({...issue,iid,id:iid})));
  else if(p==='/issues/'+ticket)send(issue);
  else if(p==='/issues/'+ticket+'/notes')send(notes);
  else if(p.startsWith('/issues/'+ticket+'/notes/'))send(notes.find(n=>n.id===Number(p.split('/').at(-1)))||null);
  else if(p==='/issues/'+ticket+'/links')send([{iid:24,project_id:12}]);
  else if(p==='/issues/24')send(limited?null:{iid:24},limited?404:200);
  else if(p==='/issues/24/notes')send(stage==='manual'?[manual]:[]);
  else if(p==='/issues/24/notes/12')send(limited?null:manual,limited?404:200);
  else if(p==='/pipelines')send([{id:4,sha:jobs.includes(84)?next:current},{id:2,sha:'a'.repeat(40)}]);
  else if(p==='/pipelines/4/jobs')send(jobs.map(id=>({id,commit:{id:id===84?next:current},artifacts_file:{filename:'reports.zip'}})));
  else if(p==='/pipelines/2/jobs')send([{id:78,commit:{id:'a'.repeat(40)},artifacts_file:{filename:'old.zip'}}]);
  else if(p.startsWith('/jobs/')) {
    const id=Number(p.split('/')[2]);
    if(stage==='hidden-artifact') {send({},403);return true;}
    if(stage==='removed-result') {send([]);return true;}
    const row={scenario,environment:id===80?'sandbox':prod,result:id===81?'fail':'pass',sha:id===78?'a'.repeat(40):id===84?next:current};
    if(id===81) Object.assign(row,{observation:'retry-6',subject:'payment-A'});
    if(id===83 && p.endsWith('delivery-trace.json')) Object.assign(row,{observation:'retry-6',actualSubject:'payment-B'});
    if(id===83) row.correction={report:corrections.get(repo),reason:'流水号对照确认第六次属于另一笔支付。'};
    // Advance only after the reviewed commit has been selected and CI evidence read.
    if(id===82 && advanceDuringReview.delete(repo)) changes.set(repo,'new-head');
    send([row]);
  } else if(p==='/deployments' || p==='/deployments/3'){
    const deployment={id:3,iid:3,status:'success',sha:current,environment:{id:2,name:prod}};
    send(p.endsWith('/3')?deployment:['failed','conflict','passed','new-head'].includes(stage)?[deployment]:[]);
  } else send({},404);
  return true;
}
