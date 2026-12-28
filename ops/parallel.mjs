import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {readIssues, schedule} from './parallel-plan.mjs';

const hash=data=>createHash('sha256').update(data).digest('hex');
const read=path=>JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
const git=(cwd,args,extra={})=>execFileSync('git',args,{cwd,windowsHide:true,stdio:['pipe','pipe','pipe'],
  maxBuffer:32*1024*1024,...extra});
const str=(cwd,...args)=>git(cwd,args).toString().trim();
const names=(cwd,...args)=>git(cwd,args).toString().split('\0').filter(Boolean);
const root=realpathSync(process.cwd());
const head=dir=>str(dir,'rev-parse','HEAD');
const smokeFile='ops/parallel-smoke.mjs';
const script=fileURLToPath(new URL('./parallel-smoke.mjs',import.meta.url));
const workerEnv=()=>Object.fromEntries(Object.entries(process.env).filter(([key])=>
  /^(path|pathext|systemroot|windir|comspec|home|homedrive|homepath|userprofile|java_home|m2_home|maven_home|lang|tmp|temp|tmpdir)$/i.test(key)));

function config(feature) {
  const issues=readIssues(feature);
  const dir=join('.scratch',feature);
  const path=join(dir,'parallel.json');
  const plan=regular(root,'.scratch/'+feature+'/parallel.json')?read(path):{};
  const result=schedule(issues,plan);
  const tasks=plan.tasks??[];
  const docs=readdirSync(join(dir,'issues')).filter(name=>/\.md$/i.test(name)).sort()
    .map(name=>[name,hash(readFileSync(join(dir,'issues',name)))]);
  const spec=regular(root,'.scratch/'+feature+'/spec.md')?hash(readFileSync(join(dir,'spec.md'))):null;
  const fingerprint=hash(JSON.stringify([docs,spec,plan]));
  return {feature,tasks,fingerprint,result};
}

function regular(dir,file) {
  let path=dir;
  for(const part of file.split('/')) {
    path=join(path,part);
    const stat=lstatSync(path,{throwIfNoEntry:false});
    if(!stat) return false;
    assert(!stat.isSymbolicLink(),'不允许链接 '+file);
    if(path===join(dir,file)) assert(stat.isFile(),'不是普通文件 '+file);
    else assert(stat.isDirectory(),'父路径不是目录 '+file);
  }
  return true;
}

function checkTargets(tasks) {
  const files=tasks.flatMap(t=>t.files);
  for(const file of files) {
    assert(!/^(?:\.git|target|data|node_modules|\.venv)(?:\/|$)/i.test(file),'禁止写入本机状态目录');
    if(regular(root,file)) {
      assert(names(root,'ls-files','-z','--',':(literal)'+file).includes(file),'目标路径已有本地文件 '+file);
    }
  }
  assert(!str(root,'status','--porcelain','--untracked-files=all','--ignored','--',
    ...files.map(f=>':(literal)'+f)),'主目录目标文件存在改动，请保留现场');
}

// 用临时索引生成包含新文件的补丁，不把开发者的工作放入任何真实暂存区。
function changes(run,task) {
  const dir=join(run.dir,task.id);
  assert.equal(realpathSync(dir),dir);
  assert.equal(realpathSync.native(str(dir,'rev-parse','--show-toplevel')),realpathSync.native(dir));
  assert.equal(realpathSync.native(str(dir,'rev-parse','--path-format=absolute','--git-common-dir')),realpathSync.native(run.common));
  assert.equal(head(dir),run.base,'任务基点已变化');
  assert.equal(str(dir,'rev-parse','--abbrev-ref','HEAD'),'HEAD','任务不再是独立的 detached HEAD');
  assert(!str(dir,'diff','--cached','--name-only'),'请保留未暂存改动');
  const ignored=names(dir,'ls-files','-z','--others','--ignored','--exclude-standard');
  assert(ignored.every(file=>file.startsWith('target/')),'任务存在额外的忽略文件，保留现场');
  if(existsSync(join(dir,'target'))) assert(lstatSync(join(dir,'target')).isDirectory(),'构建目录不能是链接');
  const files=[...names(dir,'diff','--no-renames','--name-only','-z','HEAD','--'),
    ...names(dir,'ls-files','--others','--exclude-standard','-z')].sort();
  for(const file of files) {
    assert(task.files.includes(file),task.id+' 超出分工 '+file);
    regular(dir,file);
  }
  if(!files.length) return {files,patch:Buffer.alloc(0)};
  const index=join(run.dir,randomUUID()+'.index');
  const env={...process.env,GIT_INDEX_FILE:index,GIT_LITERAL_PATHSPECS:'1'};
  try {
    git(dir,['read-tree','HEAD'],{env});
    git(dir,['add','-A','--',...files],{env});
    const patch=git(dir,['diff','--cached','--no-ext-diff','--no-textconv','--binary','--no-renames','HEAD','--'],{env});
    assert(patch.length,'只有换行符等无效变动');
    return {files,patch};
  } finally {if(existsSync(index)) unlinkSync(index);}
}

const digest=items=>items.map(({patch})=>hash(patch));
const combined=items=>Buffer.concat(items.map(i=>i.patch));
const apply=(dir,patch,...flags)=>git(dir,['apply','--whitespace=nowarn',...flags,'-'],{input:patch});

export async function smokeAll(tasks,dir) {
  const barrier=mkdtempSync(join(dir,'smoke-'));
  let released=false;
  const jobs=tasks.map(({id,files})=>new Promise((done,reject)=>{
    const cwd=join(dir,id);
    const entry=files.includes(smokeFile)?join(cwd,smokeFile):script;
    const child=spawn(process.execPath,[entry,id],{cwd,windowsHide:true,
      env:{...workerEnv(),PARALLEL_BARRIER:barrier},stdio:['ignore','pipe','inherit']});
    let output='';
    child.stdout.on('data',chunk=>{output+=chunk;});
    child.on('error',reject);
    child.once('exit',code=>{
      if(code===0 && !released) reject(Error('任务 '+id+' 在并发同步前提前退出'));
    });
    child.on('close',code=>{
      try {
        assert.equal(code,0,'任务 '+id+' 冒烟失败');
        const row=JSON.parse(output.trim().split('\n').at(-1));
        assert(row.id===id && row.manualCount===1 && Number.isInteger(row.port) && row.port>0 && row.manualId
          && /^[a-f0-9]{64}$/.test(row.jarHash));
        const ready=read(join(barrier,id+'.ready'));
        for(const k of ['id','port','manualId','jarHash']) assert.equal(row[k],ready[k]);
        done(row);
      } catch(e) {reject(e);}
    });
  }));
  const all=Promise.all(jobs);
  // 任何一个任务提前退出都不能当作并发验证成功。
  try {
    const deadline=Date.now()+180000;
    while(!tasks.every(t=>existsSync(join(barrier,t.id+'.ready')))) {
      assert(Date.now()<deadline,'等待并发验证超时');
      await Promise.race([delay(150),all.then(()=>{throw Error('实例未进入同步点');})]);
    }
    released=true;
    writeFileSync(join(barrier,'go'),'go',{flag:'wx'});
    const results=await all;
    for(const key of ['port','manualId']) assert.equal(new Set(results.map(r=>r[key])).size,tasks.length,key+' 重复');
    return results;
  } finally {
    if(!existsSync(join(barrier,'go'))) writeFileSync(join(barrier,'go'),'abort');
    await Promise.allSettled(jobs);
  }
}

export async function main([action,feature,...extra]) {
  assert(feature && !extra.length && ['plan','open','smoke','integrate','close'].includes(action),
    '用法 npm run parallel -- plan|open|smoke|integrate|close <功能名>');
  assert.equal(realpathSync.native(str(root,'rev-parse','--show-toplevel')),realpathSync.native(root),'请在仓库根目录运行');
  const common=realpathSync(str(root,'rev-parse','--path-format=absolute','--git-common-dir'));
  const state=join(common,'parallel-development.json');
  const lock=state+'.lock';
  if(action==='plan') return config(feature).result;
  writeFileSync(lock,JSON.stringify({root,pid:process.pid}),{flag:'wx'});
  const save=run=>{
    const temp=state+'.'+randomUUID();
    writeFileSync(temp,JSON.stringify(run,null,2),{flag:'wx'});
    renameSync(temp,state);
  };
  try {
    if(action==='open') {
      assert(!existsSync(state),'同一仓库已有并行批次，先核对 '+state);
      const {tasks,fingerprint}=config(feature);
      assert(tasks.length>=2,'至少分配两张可并行任务');
      checkTargets(tasks);
      const base=head(root);
      const dir=realpathSync(mkdtempSync(join(tmpdir(),'qa-work-')));
      const run={root,common,feature,tasks,base,fingerprint,dir,phase:'opening',created:[]};
      save(run);
      for(const {id} of tasks) {
        git(root,['worktree','add','--detach',join(dir,id),base]);
        run.created.push(id);
        save(run);
      }
      run.phase='open';
      save(run);
      return {base,dir,tasks,state};
    }
    const run=read(state);
    assert(run.root===root && run.common===common && run.feature===feature,'批次与当前项目不符');
    assert.equal(realpathSync(run.dir),run.dir);
    assert(run.dir.startsWith(join(realpathSync(tmpdir()),'qa-work-')) && /[\\/]qa-work-[a-zA-Z0-9]{6}$/.test(run.dir),'批次路径不符');
    if(action==='close') {
      // 不强制删除。任何尚未转交的改动都留在原工作目录。
      for(const id of [...run.created]) {
        assert(/^\d+$/.test(id),'任务编号不符');
        const task=run.tasks.find(t=>t.id===id);
        const dir=join(run.dir,id);
        const {files,patch}=changes(run,task);
        const target=join(dir,'target');
        const archive=join(run.dir,id+'-target');
        if(existsSync(target)) {
          assert(lstatSync(target).isDirectory() && !existsSync(archive) && !str(dir,'ls-files','--','target'),
            '不能安全保留构建目录');
        }
        if(files.length) {
          assert(run.phase==='integrated' && run.hashes[run.tasks.indexOf(task)]===hash(patch),'存在未转交的改动');
          apply(root,patch,'--reverse','--check');
          apply(dir,patch,'--reverse','--check');
          apply(dir,patch,'--reverse');
        }
        if(existsSync(target)) renameSync(target,archive);
        git(root,['worktree','remove',dir]);
        run.created=run.created.filter(n=>n!==id);
        save(run);
      }
      writeFileSync(join(run.dir,'report.json'),JSON.stringify(run,null,2));
      unlinkSync(state);
      return {closed:true,dir:run.dir};
    }
    const {tasks,fingerprint}=config(feature);
    assert(run.phase==='open' && run.base===head(root) && run.fingerprint===fingerprint,'基点、分工、任务状态或批次阶段已变化');
    checkTargets(tasks);
    const inspect=()=>tasks.map(t=>changes(run,t));
    const items=inspect();
    const hashes=digest(items);
    if(action==='smoke') {
      delete run.hashes;
      save(run);
      const results=await smokeAll(tasks,run.dir);
      assert.deepEqual(digest(inspect()),hashes,'验证过程中任务有变化');
      Object.assign(run,{hashes,results,runner:hash(readFileSync(script))});
      save(run);
      return {base:run.base,results};
    }
    assert(items.every(i=>i.patch.length),'存在未交付任务');
    assert(run.runner===hash(readFileSync(script)) && hashes.every((h,i)=>h===run.hashes?.[i]),
      '请先对当前内容执行 smoke');
    const patch=combined(items);
    apply(root,patch,'--check');
    checkTargets(tasks);
    apply(root,patch);
    run.phase='integrated';
    save(run);
    return {base:run.base,files:items.flatMap(i=>i.files),next:'npm run parallel:verify'};
  } finally {unlinkSync(lock);}
}

if(import.meta.url===pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(result=>console.log(JSON.stringify(result,null,2)))
    .catch(err=>{console.error(err.message);process.exitCode=1;});
}
