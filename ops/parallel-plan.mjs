import assert from 'node:assert/strict';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const statuses = new Set(['needs-triage', 'needs-info', 'ready-for-agent', 'ready-for-human', 'wontfix']);
const validId = id => typeof id === 'string' && /^(?:0[1-9]|[1-9]\d+)$/.test(id) && Number.isSafeInteger(Number(id));
const compare = (a, b) => Number(a.id) - Number(b.id);
const canonical = s => s.normalize('NFC').toUpperCase();
const text = s => typeof s === 'string' && s.trim().length > 0;

function safePart(name) {
  return text(name) && name === name.trim() && !/[<>:"/\\|?*\[\]\x00-\x1f]|[. ]$/.test(name)
    && !/^(?:\.git|git~\d+|(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?)$/i.test(name);
}

export function parseIssue(name, content) {
  const id = /^(\d+)-.+\.md$/i.exec(name)?.[1];
  assert(validId(id), '任务文件名应为 01-任务名.md 等格式 ' + name);
  const fields = new Map();
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^##\s+Comments\s*$/i.test(line)) break;
    if (!/^(?:\*\*)?(?:Status\b|Blocked\s+by\b)/i.test(line)) continue;
    const match = /^(?:\*\*(Status|Blocked by)(?::\*\*|\*\*:)|(Status|Blocked by):)\s*(.+)$/i.exec(line);
    assert(match, name + ' 的状态或前置任务格式错误');
    const key = (match[1] || match[2]).toLowerCase();
    assert(!fields.has(key), name + ' 重复字段 ' + key);
    fields.set(key, match[3]);
  }
  const status = fields.get('status');
  assert(statuses.has(status), name + ' 缺失或不支持的状态');
  const deps = fields.get('blocked by');
  const blockedBy = !deps || /^(?:None(?: \(can start immediately\))?|无)$/i.test(deps)
    ? [] : deps.split(/[,，、]/).map(s => s.trim());
  assert(blockedBy.every(validId), name + ' 前置任务编号格式错误');
  return { id, status, blockedBy };
}

export function readIssues(feature, root = process.cwd()) {
  assert(safePart(feature), '功能名必须是单个目录名');
  let folder = root;
  for (const part of ['.scratch', feature, 'issues']) {
    folder = join(folder, part);
    assert(lstatSync(folder).isDirectory(), '任务路径不可是符号链接或文件 ' + part);
  }
  const issues = readdirSync(folder).filter(name => /\.md$/i.test(name)).map(name => {
    const path = join(folder, name);
    assert(lstatSync(path).isFile(), '任务必须为普通文件 ' + name);
    return parseIssue(name, readFileSync(path, 'utf8'));
  }).sort(compare);
  schedule(issues); // 读取任务时一并校验整个依赖图。
  return issues;
}

function checkAssignments(tasks, ready) {
  assert(Array.isArray(tasks), 'tasks 必须是数组');
  const assigned = new Set(), files = new Map(), locks = new Map();
  for (const { id, files: paths, resources = [] } of tasks) {
    assert(ready.includes(id), '任务当前不可启动 ' + id);
    assert(!assigned.has(id), '重复分配任务 ' + id);
    assigned.add(id);
    assert(Array.isArray(paths) && paths.length, id + ' 缺少精确的文件范围');
    for (const path of paths) {
      assert(text(path) && path.split('/').every(safePart), id + ' 文件路径无效 ' + path);
      const key = canonical(path);
      for (const [other, owner] of files) {
        assert(key !== other && !key.startsWith(other + '/') && !other.startsWith(key + '/'),
          owner + ' 和 ' + id + ' 文件范围冲突 ' + path);
      }
      files.set(key, id);
    }
    assert(Array.isArray(resources), id + ' 的资源声明须为数组');
    for (const resource of resources) {
      assert(text(resource) && resource === resource.trim(), id + ' 的资源名无效');
      const key = canonical(resource);
      assert(!locks.has(key), locks.get(key) + ' 和 ' + id + ' 共享资源冲突 ' + resource);
      locks.set(key, id);
    }
  }
}

export function schedule(issues, { accepted = {}, tasks = [] } = {}) {
  assert(Array.isArray(issues) && issues.length, '未找到任务');
  const all = new Map();
  for (const { id, status, blockedBy } of issues) {
    assert(validId(id) && !all.has(id), '任务编号格式错误或重复 ' + id);
    assert(statuses.has(status), id + ' 的任务状态无效');
    assert(Array.isArray(blockedBy) && new Set(blockedBy).size === blockedBy.length, id + ' 前置任务重复或缺失');
    all.set(id, status);
  }
  for (const { id, blockedBy } of issues) {
    for (const dep of blockedBy) assert(all.has(dep), id + ' 未知前置任务 ' + dep);
  }

  assert(accepted && typeof accepted === 'object' && !Array.isArray(accepted), 'accepted 须为编号到验收证据的映射');
  const done = new Set();
  for (const [id, evidence] of Object.entries(accepted)) {
    assert(all.has(id) && all.get(id) !== 'wontfix' && text(evidence), '验收记录无效 ' + id);
    done.add(id);
  }
  const ordered = [...issues].sort(compare);
  const ready = [], blocked = [];
  for (const { id, status, blockedBy } of ordered) {
    const missing = blockedBy.filter(dep => !done.has(dep));
    if (done.has(id)) assert(!missing.length, id + ' 已标记验收但前置任务缺少证据 ' + missing.join(', '));
    else if (!missing.length && status === 'ready-for-agent') ready.push(id);
    else blocked.push({ id, status, blockedBy: missing });
  }
  // 已验收项深度为 0，但仍须遍历其依赖，不能用验收记录掩盖循环。
  const waves = [], depths = new Map();
  let pending = ordered;
  while (pending.length) {
    const next = pending.filter(t => t.blockedBy.every(dep => depths.has(dep)));
    assert(next.length, '存在循环依赖，无法排期 ' + pending.map(t => t.id).join(', '));
    for (const { id, blockedBy } of next) {
      depths.set(id, done.has(id) ? 0 : Math.max(0, ...blockedBy.map(dep => depths.get(dep))) + 1);
    }
    pending = pending.filter(t => !depths.has(t.id));
  }
  for (const { id } of ordered) {
    if (!done.has(id)) (waves[depths.get(id) - 1] ??= []).push(id);
  }
  checkAssignments(tasks, ready);
  return { waves, ready, blocked };
}
