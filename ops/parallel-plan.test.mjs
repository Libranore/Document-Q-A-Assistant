import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIssue, readIssues, schedule } from './parallel-plan.mjs';

// GitLab 授权历史批次的依赖拓扑，不读取当前工作区里可能尚未提交的任务文件。
const byId = ['','', '02','02','01, 03, 04','03','03','01, 03','08','08','10','09, 11',
  '', '08, 13','14','14','16','09, 17','16','17','13','14, 21','09, 16, 21'];
const issues = byId.map((deps, i) => parseIssue(String(i + 1).padStart(2, '0') + '-任务.md',
  '# 任务\r\n**Blocked by:** ' + (deps || 'None (can start immediately)') + '\r\n**Status:** ready-for-agent'));
const task = (id, file, resources) => ({ id, files: [file], resources });

test('普通与加粗字段兼容，忽略讨论内容，缺失状态或不规范的依赖不能自动解锁', () => {
  const parse = s => parseIssue('02-示例.md', s);
  const status = 'Status: ready-for-agent\n';
  assert.deepEqual(parse(status + '## Comments\nBlocked by: 01'), {id:'02', status:'ready-for-agent', blockedBy:[]});
  assert.deepEqual(parse(status + 'Blocked by: 01').blockedBy, ['01']);
  assert.deepEqual(parse('**Status**: ready-for-agent\n**Blocked by**: 01').blockedBy, ['01']);
  for (const field of ['Blocked by: ', 'Blocked by: 1', 'Blocked by: 01,', 'Blocked by: 01 和 02',
    'Blocked by 01', 'Blocked by: 01\nBlocked by: 03', '**Status:** needs-info']) {
    assert.throws(() => parse(status + field));
  }
  assert.throws(() => parse('Status: closed'));
  assert.throws(() => parse('Blocked by: None'));
  assert.throws(() => parseIssue('1-示例.md', status));
  for (const feature of ['..','a/b','a\\b','C:secret','.git']) assert.throws(() => readIssues(feature), /功能名/);
});

test('打乱的 23 项任务仍排出原来 7 批，单个前置验收后即可提前启动', () => {
  const initial = schedule([...issues].reverse());
  assert.deepEqual(initial.waves, [
    ['01','02','13'], ['03','04','21'], ['05','06','07','08'], ['09','10','14'],
    ['11','15','16','22'], ['12','17','19','23'], ['18','20']
  ]);
  assert.deepEqual(initial.ready, initial.waves[0]);
  const next = schedule(issues, { accepted:{'02':'已核对回调和身份'}, tasks:[
    task('03','src/个人授权.java'), task('04','src/个人授权.test.java'), task('13','docs/草稿.md',['任务接口'])
  ] });
  assert.deepEqual(next.ready, ['01','03','04','13']);
  assert.deepEqual(next.waves[0], next.ready);
  assert.deepEqual(next.blocked.find(t => t.id === '05').blockedBy, ['01','03','04']);
  assert.throws(() => schedule(issues, {tasks:[task('03','a')]}), /不可启动/);
});

test('理论可排期不代表可交给开发代理，已验收的任务不得重派', () => {
  const rest = ['needs-triage','needs-info','ready-for-human','wontfix'].map((status,i) =>
    ({...issues[i], status, blockedBy:[]}));
  assert.deepEqual(schedule(rest).ready, []);
  for (const {id} of rest) assert.throws(() => schedule(rest, {tasks:[task(id,'a')]}));
  assert.throws(() => schedule(issues, {accepted:{'01':'已验收'}, tasks:[task('01','a')]}));
  assert.deepEqual(schedule(issues.slice(0,1), {accepted:{'01':'已验收'}}), {waves:[],ready:[],blocked:[]});
});

test('重复、未知、循环依赖、空验收证据和缺少间接前置证据均拒绝', () => {
  const pair = [ {...issues[0], blockedBy:['02']}, {...issues[1], blockedBy:['01']} ];
  assert.throws(() => schedule(pair), /循环/);
  assert.throws(() => schedule(pair, {accepted:{'01':'记录 A','02':'记录 B'}}), /循环/);
  assert.throws(() => schedule([issues[0],issues[0]]), /重复/);
  assert.throws(() => schedule([issues[2]]), /未知/);
  assert.throws(() => schedule([{...issues[0], blockedBy:['01','01']}]), /重复/);
  for (const accepted of [null, [], {'99':'不存在'}, {'01':' '}, {'01':true}, {'03':'已验收','06':'已验收'}])
    assert.throws(() => schedule(issues, {accepted}));
});

test('精确文件范围及命名资源互斥，拒绝 Windows 路径别名、越界和通配符', () => {
  const check = tasks => schedule(issues, {tasks});
  const first = task('01','src/Main.java',['数据库迁移']);
  for (const file of ['src/main.java','SRC','src/Main.java/sub','/tmp','C:/a','file:stream',
    '../secret','x/../secret','a/./b','a\\b','.GiT/config','git~1/HEAD','a//b','a.','con.txt','a*','a?','x/[ab]','']) {
    assert.throws(() => check([first, task('02',file)]), /文件/);
  }
  assert.throws(() => check([first,task('02','b',['数据库迁移'])]), /资源冲突/);
  assert.throws(() => check([first,task('01','b')]), /重复/);
  assert.throws(() => check([{id:'01', files:[]}]));
  assert.throws(() => check([task('01','a',[' '])]));
  assert.throws(() => check([task('01','a',['OAuth']),task('02','b',['oauth'])]));
});
