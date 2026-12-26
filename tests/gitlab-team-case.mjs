// Separate member tokens see different MRs and confidential issues in the same repository.
export const cases=[
  {iid:1,sha:'1'.repeat(40),path:'rules/production.md',branch:'maintenance',at:'2026-03-01',
   text:'# 正式环境\n\n支付失败后最多重试 3 次。\n\n下周一发布后生效。',modules:['payments','orders']},
  {iid:2,sha:'2'.repeat(40),path:'rules/sandbox.md',branch:'sandbox',at:'2026-03-01',
   text:'# 沙箱\n\n支付失败后最多重试 5 次。',modules:['payments']},
  {iid:3,sha:'3'.repeat(40),path:'rules/next.md',branch:'next',at:'2026-03-10',
   text:'# 正式环境\n\n支付失败后最多重试 7 次。',modules:['payments']},
  {iid:4,sha:'4'.repeat(40),path:'rules/revision.md',branch:'maintenance',at:'2026-03-18',
   text:'# 正式环境\n\n本修订替代 maintenance 分支原 3 次规则，支付失败后最多重试 4 次。',modules:['payments']},
];
const note=(id,day,body)=>({id,created_at:day+'T09:00:00Z',body,system:false,author:{username:'lead'}});
const edits=new Map();
const reasons=[note(73,'2026-03-03','采纳理由：避免重复扣款。'),note(74,'2026-03-03','讨论意见：降低调试成本。')];
const notes=[note(71,'2026-03-03','暂缓开发，等待发布排期。'),note(72,'2026-03-06','此前要求暂缓开发，现恢复开发。')];
export function teamCase(req,url,token,send) {
  // Keep this revision on the fixture timeline. Node and JVM clocks can disagree at the query boundary.
  if(url.pathname==='/edit-issue' && req.method==='POST') {
    edits.set(url.searchParams.get('token'),'2026-03-20T01:00:00Z');
    send({});
    return true;
  }
  const root='/api/v4/projects/team/collab';
  const path=decodeURIComponent(url.pathname);
  if(!path.startsWith(root)) return false;
  const p=path.slice(root.length), limited=token.startsWith('limited');
  const visible=cases.filter(c=>!limited || c.iid===2);
  const issue={iid:41,id:141,project_id:12,title:'扣款异常处理',description:'财务核对暗号为银杏。',updated_at:'2026-03-01T01:00:00Z'};
  if(edits.has(token)) {issue.description='财务核对暗号为白杨。';issue.updated_at=edits.get(token);}
  if(p==='') send({id:12,path_with_namespace:'team/collab'});
  else if(p==='/issues') send(limited?[]:[issue]);
  else if(p==='/issues/41') send(limited?{}:issue,limited?404:200);
  else if(p==='/repository/tree') send(['payments','orders','common'].map(name=>({type:'tree',name})));
  else if(p==='/merge_requests') send(visible.map(c=>({iid:c.iid})));
  else if(p.startsWith('/repository/files/')) {
    const c=visible.find(c=>c.sha===url.searchParams.get('ref') && p.endsWith(c.path));
    send(c?{blob_id:c.sha,content:Buffer.from(c.text).toString('base64')}:{},c?200:404);
  } else {
    const m=p.match(/^\/merge_requests\/(\d+)(.*)$/),c=visible.find(c=>c.iid===Number(m?.[1]));
    if(!c) send({},404);
    else switch(m[2]) {
      case '':send({iid:c.iid,sha:c.sha,source_branch:c.branch,target_branch:'main',author:{username:'lead'}});break;
      case '/versions':send([{id:1,head_commit_sha:c.sha,created_at:c.at+'T08:00:00Z'}]);break;
      case '/versions/1':send({diffs:[{new_path:c.path},...c.modules.map(m=>({new_path:m+'/service.java'}))]});break;
      case '/notes':send(c.iid===1?[...notes,reasons[0]]:c.iid===2?[reasons[1]]:[]);break;
      case '/notes/73':case '/notes/74':send(reasons.find(n=>m[2].endsWith(String(n.id))));break;
      case '/notes/71':case '/notes/72':send(notes.find(n=>m[2].endsWith(String(n.id))));break;
      case '/closes_issues':send(c.iid===1?[issue]:c.iid===3?[{...issue,id:241,project_id:21}]:[]);break;
      case '/approvals':send({approved:true});break;
      case '/approval_state':send({rules:[]});break;
      default:send({},404);
    }
  }
  return true;
}
