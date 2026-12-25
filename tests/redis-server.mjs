import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

export function startRedis(port) {
  const dir=mkdtempSync(join(tmpdir(),'delivery-redis-'));
  const config=join(dir,'redis.conf');
  writeFileSync(config, 'bind 127.0.0.1\nport '+port+'\nsave ""\nappendonly no\n');
  const child=spawn(process.env.REDIS_SERVER || 'redis-server',['redis.conf'],{cwd:dir,windowsHide:true,stdio:'ignore'});
  child.once('exit',()=>rmSync(dir,{recursive:true,force:true}));
  return child;
}
if(import.meta.url===pathToFileURL(process.argv[1]).href) {
  const redis=startRedis(Number(process.argv[2]));
  for(const signal of ['SIGTERM','SIGINT']) process.on(signal,()=>redis.kill());
  await once(redis,'exit');
}
