import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Never package an editor's dist, node_modules, .env, or prototype build.
const stage = 'target/workbench-build';
const output = 'target/classes/static/workbench';
rmSync(output, {recursive:true, force:true});
rmSync(stage, {recursive:true, force:true});
mkdirSync(stage, {recursive:true});
for (const entry of ['src', 'index.html', 'package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts']) {
  cpSync(join('frontend', entry), join(stage, entry), {recursive:true});
}

function npm(...args) {
  const win = process.platform === 'win32';
  const result = spawnSync(win ? 'cmd.exe' : 'npm', win ? ['/d','/c','npm',...args] : args, {
    cwd: stage, windowsHide: true, stdio: 'inherit',
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, '工作台构建失败');
}
npm('ci','--include=dev','--no-audit','--no-fund','--prefer-offline','--replace-registry-host=never',
  ...(process.argv[2] === 'true' ? ['--offline'] : []));
npm('run','build');

const dist = join(stage, 'dist');
const html = readFileSync(join(dist, 'index.html'), 'utf8');
const assets = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(match => match[1]);
for (const ext of ['.js', '.css']) {
  assert(assets.some(path => path.endsWith(ext)), '工作台缺少 ' + ext);
}
for (const path of assets) {
  assert(/^\/workbench\/assets\/[\w.-]+$/.test(path), '工作台资产路径错误 ' + path);
  const file = statSync(join(dist, path.slice('/workbench/'.length)));
  assert(file.isFile() && file.size > 0, '工作台资产为空 ' + path);
}
cpSync(dist, output, {recursive:true});
