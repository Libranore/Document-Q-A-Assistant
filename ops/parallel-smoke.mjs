// Run from the task worktree, even when invoked with an absolute script path.
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {isAbsolute, join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const id=process.argv[2];
const barrier=process.env.PARALLEL_BARRIER;
const jar='target/manual-workspace-0.1.0.jar';
const temp=resolve('target/parallel-smoke');
const marker=randomUUID();

// Omit inherited Spring, delivery, model, proxy and JVM overrides. In particular,
// setting delivery.jdbc-url would switch the application into multi-user mode.
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
  /^(path|pathext|systemroot|windir|comspec|home|homedrive|homepath|userprofile|java_home|m2_home|maven_home|lang)$/i.test(key)));
Object.assign(env,{TEMP:temp,TMP:temp,TMPDIR:temp});
const options={env,windowsHide:true};

function build() {
  mkdirSync(temp,{recursive:true});
  const win=process.platform==='win32';
  const result=spawnSync(win?'cmd.exe':'mvn',win?['/d','/c','mvn -q -o package']:['-q','-o','package'],
    {...options,timeout:180000,stdio:['ignore',2,2]});
  if(result.error) throw result.error;
  assert.equal(result.status,0,'离线 Maven 构建失败，请检查本地依赖');
  return createHash('sha256').update(readFileSync(jar)).digest('hex');
}

function appPort(app) {
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('等待应用启动超时')),60000);
    let tail='';
    app.stdout.setEncoding('utf8').on('data',chunk=>{
      tail=(tail+chunk).slice(-8192);
      const match=tail.match(/Tomcat started on port (\d+)\b/);
      if(match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    app.once('error',reject);
    app.once('close',()=>{
      clearTimeout(timer);
      reject(Error('应用在启动阶段退出'));
    });
  });
}

async function probe(app,port,jarHash) {
  const endpoint='http://127.0.0.1:'+port+'/api/manuals';
  const alive=()=>assert(app.exitCode===null && app.signalCode===null && !app.killed,'应用提前退出');
  async function request(path='',init={}) {
    alive();
    const res=await fetch(endpoint+path,{...init,signal:AbortSignal.timeout(5000),redirect:'error'});
    assert(res.ok,'手册接口返回 HTTP '+res.status);
    return res.json();
  }
  const filename='smoke-'+id+'.md';
  const text='Synthetic manual '+id+' '+marker;
  assert.deepEqual(await request(),[],'启动时发现其他手册');
  const body=new FormData();
  body.append('file',new Blob([text],{type:'text/markdown'}),filename);
  const {id:manualId}=await request('',{method:'POST',body});
  assert.match(manualId,/^[a-f0-9-]{36}$/);
  const result={id,port,manualId,jarHash};
  if(barrier) {
    // Coordinator creates go only after all participating applications have written.
    const go=join(barrier,'go');
    assert(!existsSync(go),'并发同步目录已使用');
    writeFileSync(join(barrier,id+'.ready'),JSON.stringify(result),{flag:'wx'});
    const deadline=Date.now()+120000;
    while(!existsSync(go)) {
      alive();
      assert(Date.now()<deadline,'等待其他任务写入超时');
      await delay(100);
    }
  }
  const deadline=Date.now()+15000;
  while(true) {
    const rows=await request();
    assert(rows.length===1 && rows[0].id===manualId && rows[0].filename===filename,'发现其他任务的数据或缺少本任务手册');
    if(rows[0].latestAvailableVersion?.number===1) break;
    assert(Date.now()<deadline,'手册索引超时');
    await delay(100);
  }
  const source=await request('/'+manualId+'/versions/1/source');
  assert(source.text===text,'原文与本任务合成内容不符');
  alive();
  return {...result,manualCount:1};
}

async function main() {
  assert(process.argv.length===3 && /^[A-Za-z0-9_-]{1,64}$/.test(id),'请传入单个任务编号');
  if(barrier) assert(isAbsolute(barrier) && statSync(barrier).isDirectory(),'并发同步目录无效');
  // On Windows a PATH shim can spawn another JVM and leave it running on kill.
  const win=process.platform==='win32';
  if(win) assert(process.env.JAVA_HOME,'Windows 隔离运行需要 JAVA_HOME 指向 JDK');
  const java=win?join(process.env.JAVA_HOME,'bin','java.exe'):'java';
  const jarHash=build();
  // No external config files or file-backed data. The kernel assigns a free port.
  const app=spawn(java,['-Djava.io.tmpdir='+temp,'-jar',jar,
    '--spring.config.location=optional:classpath:/smoke-'+marker+'.properties',
    '--spring.datasource.url=jdbc:h2:mem:smoke-'+marker,'--spring.sql.init.mode=always',
    '--server.address=127.0.0.1','--server.port=0'],{...options,stdio:['ignore','pipe','inherit']});
  const closed=new Promise(resolve=>app.once('close',resolve));
  const stop=()=>app.kill();
  process.once('SIGINT',stop);
  process.once('SIGTERM',stop);
  try {
    return await probe(app,await appPort(app),jarHash);
  } finally {
    stop();
    const force=setTimeout(()=>app.kill('SIGKILL'),5000);
    await closed;
    clearTimeout(force);
    process.off('SIGINT',stop);
    process.off('SIGTERM',stop);
  }
}

main().then(result=>console.log(JSON.stringify(result))).catch(error=>{
  console.error('隔离冒烟失败',error.message);
  process.exitCode=1;
});
