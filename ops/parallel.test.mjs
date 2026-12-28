import assert from 'node:assert/strict';
import {test} from 'node:test';
import {execFileSync,spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';

// 在一次性仓库中走真实 Git 流程，替代 Java 的进程只模拟并发同步点。
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'qa-flow-test-'));
  const cwd=join(dir,'repo');
  mkdirSync(cwd);
  const env={...process.env,PARALLEL_TEST_PRIVATE:'hidden',TMP:dir,TEMP:dir,TMPDIR:dir,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(dir,'no-config')};
  for(const key of ['GIT_DIR','GIT_INDEX_FILE','GIT_WORK_TREE','GIT_COMMON_DIR']) delete env[key];
  const opts={cwd,env,windowsHide:true,encoding:'utf8',stdio:'pipe'};
  const git=(...args)=>execFileSync('git',args,opts).trim();
  const cli=(action,expectError)=>{
    const result=spawnSync(process.execPath,[join(dir,'parallel.mjs'),action,'test'],{...opts,timeout:30000});
    assert.ifError(result.error);
    if(expectError) {
      assert.equal(result.status,1);
      assert.match(result.stderr,expectError);
    } else {
      assert.equal(result.status,0,result.stderr);
      return JSON.parse(result.stdout);
    }
  };
  t.after(()=>{
    assert.equal(dirname(realpathSync.native(dir)),realpathSync.native(tmpdir()));
    rmSync(dir,{recursive:true,force:true});
  });
  for(const file of ['parallel.mjs','parallel-plan.mjs']) copyFileSync('ops/'+file,join(dir,file));
  writeFileSync(join(dir,'parallel-smoke.mjs'),[
    "import {existsSync,writeFileSync} from 'node:fs';",
    "import {setTimeout as delay} from 'node:timers/promises';",
    "const id=process.argv[2],dir=process.env.PARALLEL_BARRIER;",
    "if(process.env.PARALLEL_TEST_PRIVATE) throw Error('unexpected inherited environment');",
    "const row={id,port:3000+Number(id),manualId:id,manualCount:1,jarHash:'a'.repeat(64)};",
    "writeFileSync(dir+'/'+id+'.ready',JSON.stringify(row));",
    "while(!existsSync(dir+'/go')) await delay(20);",
    "console.log(JSON.stringify(row));"
  ].join('\n'));
  git('init','-q');
  const feature=join(cwd,'.scratch','test');
  mkdirSync(join(feature,'issues'),{recursive:true});
  for(const id of ['01','02']) writeFileSync(join(feature,'issues',id+'-task.md'),'Status: ready-for-agent\n');
  const tasks=[{id:'01',files:['one.txt']},{id:'02',files:['two.txt','ops/parallel-smoke.mjs']}];
  writeFileSync(join(feature,'parallel.json'),JSON.stringify({tasks}));
  writeFileSync(join(cwd,'one.txt'),'initial\n');
  writeFileSync(join(cwd,'.gitignore'),'/target/\n/data/\n');
  mkdirSync(join(cwd,'ops'));
  copyFileSync(join(dir,'parallel-smoke.mjs'),join(cwd,'ops','parallel-smoke.mjs'));
  git('add','.');
  git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-qm','fixture');
  return {cwd,cli,git};
}

test('工作树只交付约定文件，改动需重新冒烟，主目录原有暂存和未跟踪内容不变',t=>{
  const {cwd,cli,git}=fixture(t);
  writeFileSync(join(cwd,'mine.txt'),'mine');
  git('add','mine.txt');
  writeFileSync(join(cwd,'draft.txt'),'draft');
  const {dir}=cli('open');
  cli('open',/已有并行批次/);
  const one=join(dir,'01','one.txt'),two=join(dir,'02','two.txt');
  writeFileSync(one,'new\n');
  cli('integrate',/未交付/);
  writeFileSync(two,'other\n');
  cli('integrate',/smoke/);
  const extra=join(dir,'02','outside.txt');
  writeFileSync(extra,'unexpected');
  cli('smoke',/超出分工/);
  unlinkSync(extra);
  const worker=join(dir,'02','ops','parallel-smoke.mjs');
  const original=readFileSync(worker);
  writeFileSync(worker,"throw Error('broken worker');\n");
  cli('smoke',/冒烟失败/);
  writeFileSync(worker,original.toString().replace("while(!existsSync(dir+'/go')) await delay(20);",''));
  const fallback=join(dirname(cwd),'parallel-smoke.mjs');
  writeFileSync(fallback,'await new Promise(resolve=>setTimeout(resolve,500));\n'+original);
  cli('smoke',/提前退出/);
  writeFileSync(fallback,original);
  writeFileSync(worker,original);
  mkdirSync(join(dir,'02','target'));
  writeFileSync(join(dir,'02','target','notes.txt'),'retain');
  cli('smoke');
  mkdirSync(join(dir,'02','data'));
  const unexpected=join(dir,'02','data','mine');
  writeFileSync(unexpected,'mine');
  cli('integrate',/额外的忽略文件/);
  unlinkSync(unexpected);
  writeFileSync(one,'later\n');
  cli('integrate',/smoke/);
  cli('close',/未转交/);
  assert.equal(readFileSync(one,'utf8'),'later\n');
  writeFileSync(one,'new\n');
  writeFileSync(join(cwd,'two.txt'),'local');
  cli('integrate',/本地文件/);
  assert.equal(readFileSync(join(cwd,'one.txt'),'utf8').trim(),'initial');
  unlinkSync(join(cwd,'two.txt'));
  assert.deepEqual(cli('integrate').files,['one.txt','two.txt']);
  cli('close');
  assert.equal(readFileSync(join(dir,'02-target','notes.txt'),'utf8'),'retain');
  assert.equal(readFileSync(join(cwd,'one.txt'),'utf8').trim(),'new');
  assert.equal(readFileSync(join(cwd,'two.txt'),'utf8').trim(),'other');
  assert.equal(readFileSync(join(cwd,'draft.txt'),'utf8'),'draft');
  assert.equal(git('diff','--cached','--name-only'),'mine.txt');
  assert.equal(git('worktree','list').split('\n').length,1);
  assert(!existsSync(join(dir,'02')));
});

test('目标已有改动和任务说明变更时停止，未动工可撤销',t=>{
  const {cwd,cli}=fixture(t);
  writeFileSync(join(cwd,'one.txt'),'user\n');
  cli('open',/主目录目标/);
  writeFileSync(join(cwd,'one.txt'),'initial\n');
  cli('open');
  writeFileSync(join(cwd,'.scratch','test','issues','02-task.md'),'Status: ready-for-agent\nchanged\n');
  cli('integrate',/任务状态/);
  cli('close');
});
