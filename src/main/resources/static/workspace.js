import { element, link, versionLabel, citationLabel, citationHash, compareHash, renderComparison, differenceTexts, previewContext } from './source-review.js';
const byId = id => document.getElementById(id);
const manualId = new URLSearchParams(location.search).get('manual');
const scopeParam = new URLSearchParams(location.search).get('scope');
const scopeMode = !manualId && scopeParam !== null;
const requestedIds = scopeMode && scopeParam !== 'all' ? scopeParam.split(',') : [];
let queryScope = [];
let answeredScope = false;
let scopeQuestionPending = false;
const selectedIds = new Set();
let conversationId = new URLSearchParams(location.search).get('conversation');
let conversationBusy = false;
let activeQuestion = '';
let activeResult = null;
let pastTurns = [];
const states = {
  RECEIVED: { label: '已接收', pending: true },
  PROCESSING: { label: '处理中', pending: true },
  READY: { label: '可提问', searchable: true },
  EMPTY: { label: '正文为空，请更换文件重新上传' },
  FAILED: { label: '处理服务暂时不可用，原文件已保留', retryable: true },
};
const endpoint = '/api/manuals';
const detailUrl = id => '/?manual=' + encodeURIComponent(id);
const detailApi = endpoint + '/' + encodeURIComponent(manualId);

function state(manual) {
  const badge = element('span', states[manual.status].label);
  badge.className = 'status';
  badge.dataset.ready = !!states[manual.status].searchable;
  return badge;
}

function versionStatus(id, version, allowRetry) {
  if (allowRetry && states[version.status].retryable) {
    const retry = element('button', '重试');
    retry.onclick = async () => {
      retry.disabled = true;
      byId('error').textContent = '';
      try {
        await request(endpoint + '/' + id + '/versions/' + version.number + '/retry', { method: 'POST' });
      } catch (error) {
        byId('error').textContent = error.message;
      } finally {
        retry.disabled = false;
        await refresh();
      }
    };
    return [state(version), retry];
  }
  return [state(version)];
}

function actions(manual, inList) {
  const latest = manual.versions[0];
  const items = [element('span', versionLabel(latest.number)), ...versionStatus(manual.id, latest, inList)];
  const available = manual.latestAvailableVersion;
  if (available) {
    if (available.number !== latest.number) items.push(element('span', '最新可用版本 ' + versionLabel(available.number)));
    items.push(link('提问', detailUrl(manual.id) + '#ask'));
  }
  if (inList) items.push(link('版本历史', detailUrl(manual.id) + '#versions'));
  const upload = element('button', '上传新版');
  upload.onclick = () => {
    const picker = byId('version-file');
    picker.dataset.manualId = manual.id;
    picker.click();
  };
  items.push(upload);
  return items;
}

async function request(url, options, onEvent) {
  const response = await fetch(url, { cache: 'no-store', ...options });
  if(response.status===401) {
    location.replace('/projects.html?return='+encodeURIComponent(location.pathname+location.search+location.hash));
  }
  if (!response.ok) {
    const error = new Error({
      400: '请使用 UTF-8 编码的 Markdown 文件，或检查输入内容。',
      404: '找不到这份手册。', 409: '手册仍在处理，或会话中的上一问尚未结束。', 413: '文件超过 5 MB。',
      502: '模型服务暂时无法提供可核对的回答，请重试。',
      503: '请先按 README 配置在线模型，再重启工作区。',
    }[response.status] || '请求失败，请稍后重试。');
    error.status = response.status;
    error.retryable = response.status >= 500;
    throw error;
  }
  if (!onEvent) return response.json();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '', complete = false;
  try {
    while (true) {
      const {value, done} = await reader.read();
      pending += decoder.decode(value, {stream: !done});
      let newline;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type === 'error') throw new Error(event.message);
        if (complete) throw new Error('查找未完成：收到异常响应，请重试。');
        onEvent(event);
        if (event.type === 'complete') complete = true;
      }
      if (done) break;
    }
    if (!complete || pending.trim()) throw new Error('查找未完成：连接已中断，请重试。');
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

function versionAction(manual, version, archive) {
  const button = element('button', archive ? '归档' : '删除');
  button.onclick = async () => {
    button.disabled = true;
    byId('error').textContent = '';
    const url = endpoint + '/' + manual.id + '/versions/' + version.number;
    try {
      await request(archive ? url + '/archive' : url, { method: archive ? 'POST' : 'DELETE' });
      await refresh();
    } catch (error) {
      byId('error').textContent = error.status === 409 && !archive
        ? '无法删除。作答中或已有引用的版本受保护，可归档历史版本。' : error.message;
      button.disabled = false;
    }
  };
  return button;
}

function showDetail(manual) {
  byId('title').textContent = manual.filename;
  document.title = manual.filename + ' · 项目手册';
  byId('state').replaceChildren(...actions(manual, false));
  const asking = states[manual.status].searchable && location.hash === '#ask';
  const searching = states[manual.status].searchable && location.hash === '#search';
  if (states[manual.status].searchable && !searching) {
    byId('state').append(link('按关键词查原文', '#search'));
  }
  if (manual.latestAvailableVersion && !location.hash.startsWith('#source') && !location.hash.startsWith('#compare')) {
    byId('state').append(link('对照原文', compareHash(manual.id)));
  }
  const showVersions = !location.hash || location.hash === '#versions';
  byId('versions').hidden = !showVersions;
  if (showVersions) {
    const common = [], archived = [];
    for (const version of manual.versions) {
      const row = element('li', '');
      row.append(element('strong', versionLabel(version.number)), element('span', version.filename),
        ...versionStatus(manual.id, version, !version.archived));
      if (version.number === manual.latestAvailableVersion?.number) row.append(element('small', '最新可用版本'));
      else if (manual.manageableVersions.includes(version.number)) {
        if (!version.archived && states[version.status].searchable) row.append(versionAction(manual, version, true));
        row.append(versionAction(manual, version, false));
      }
      (version.archived ? archived : common).push(row);
    }
    byId('version-list').replaceChildren(...common);
    byId('archived-versions').replaceChildren(...archived);
    byId('archives').hidden = archived.length === 0;
  } else {
    byId('state').append(link('版本历史', '#versions'));
  }
  if (!answeredScope && !questionPending) showQueryScope(manual.latestAvailableVersion ? [manual] : []);
  byId('questions').hidden = !asking;
  byId('search').hidden = !searching;
  byId('results').hidden = !searching;
  updateSource();
}

let openSourceKey = '';
function updateSource() {
  const [route, query] = location.hash.split('?');
  if (route === '#compare') {
    byId('source').hidden = false;
    const params = new URLSearchParams(query);
    const id = params.get('manual');
    const manual = latestDetail?.id === id ? latestDetail : listedManuals.find(m => m.id === id);
    const readyVersions = manual?.versions.filter(v => v.status === 'READY').map(v => [v.number, v.archived]);
    const key = JSON.stringify([location.hash, readyVersions]);
    if (openSourceKey !== key) {
      openSourceKey = key;
      renderComparison(byId('source'), params, request, manual);
    }
    return true;
  }
  const match = route.match(/^#source-(?:([0-9a-f-]{36})-)?(?:v([1-9]\d*)-)?(\d+)-(\d+)-(\d+)$/);
  const id = match && (match[1] || manualId);
  byId('source').hidden = !id;
  if (!id) { openSourceKey = ''; return false; }
  if (openSourceKey !== location.hash) {
    openSourceKey = location.hash;
    showSource({manualId: id, version: Number(match[2] || 1), position: Number(match[3]), start: Number(match[4]), end: Number(match[5])});
  }
  return true;
}

async function showSource({manualId: sourceId, version, position, start, end}) {
  const hash = location.hash;
  const panel = byId('source');
  panel.textContent = '正在打开引用原文…';
  try {
    const sourceApi = endpoint + '/' + encodeURIComponent(sourceId);
    const [source, manual] = await Promise.all([
      request(sourceApi + '/versions/' + version + '/source/' + position),
      latestDetail?.id === sourceId ? latestDetail : request(sourceApi),
    ]);
    if (location.hash !== hash) return;
    const attribution = citationLabel({filename: manual.filename, version, position});
    const {text, passageStart, passageEnd} = source;
    const passageText = text.slice(passageStart, passageEnd);
    if (start >= end || end > passageText.length) throw new Error('找不到引用的原文位置。');
    const highlight = element('mark', passageText.slice(start, end));
    const passage = element('span', '');
    passage.className = 'source-passage';
    passage.append(passageText.slice(0, start), highlight, passageText.slice(end));
    const fullText = element('pre', '');
    fullText.id = 'source-text';
    fullText.append(text.slice(0, passageStart), passage, text.slice(passageEnd));
    const from = new URLSearchParams(hash.split('?')[1]).get('from');
    const comparing = from?.startsWith('#compare?');
    panel.replaceChildren(element('h2', '引用原文'), element('p', attribution),
      ...(comparing ? [link('返回版本对照', from)] : [
        element('p', '作答版本 ' + versionLabel(version)), link('对照原文', compareHash(sourceId, version)),
      ]), fullText, link('返回提问', '#ask'));
    highlight.scrollIntoView({ block: 'center' });
  } catch (error) {
    if (location.hash === hash) panel.textContent = error.message;
  }
}

let questionPending = false;
function setQuestionPending(pending) {
  questionPending = pending;
  byId('ask').querySelector('button').disabled = pending;
  byId('ask-query').disabled = pending;
  byId('ask-query').textContent = pending ? '正在回答上一个问题，请稍候' : '用这句话提问';
}

byId('ask').onsubmit = async event => {
  event.preventDefault();
  await restoration;
  if (conversationBusy) return;
  if (questionPending) return;
  const question = byId('question').value.trim();
  if (!question) { byId('answer').textContent = '请输入问题。'; return; }
  setQuestionPending(true);
  if (!conversationId) {
    conversationId = crypto.randomUUID();
    const url = new URL(location.href); url.searchParams.set('conversation', conversationId);
    history.replaceState(null, '', url);
  }
  if (activeResult) pastTurns.push({question:activeQuestion, result:activeResult});
  renderHistory();
  activeQuestion = question;
  byId('current-question').textContent = question;
  conversationBusy = true;
  const answer = byId('answer');
  answer.textContent = '正在查找手册…';
  scopeQuestionPending = scopeMode;
  const result = {supported: [], missing: []};
  activeResult = result;
  try {
    const payload = {question, conversationId};
    if (scopeMode && scopeParam === 'all') payload.all = true;
    else if (scopeMode) payload.manualIds = requestedIds;
    await request(scopeMode ? '/api/questions' : detailApi + '/questions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    }, event => {
      applyAnswerEvent(result, event);
      if (event.type === 'scope') { showQueryScope(event.scope); answeredScope = true; }
      renderAnswer(result, event.type !== 'complete');
    });


  } catch (error) {
    result.error = error.message;
    if (result.supported.length) {
      renderAnswer(result, true, true);
      answer.firstChild.textContent = error.message;
    } else answer.textContent = error.message;
  } finally {
    conversationBusy = false;
    scopeQuestionPending = false;
    setQuestionPending(false);
  }
};

function answerDifferences(sources) {
  const documents = new Map();
  return differenceTexts(sources, ({ citation }) => {
    const url = endpoint + '/' + citation.manualId + '/versions/' + (citation.version ?? 1) + '/source';
    if (!documents.has(url)) documents.set(url, request(url).catch(error => { documents.delete(url); throw error; }));
    return documents.get(url).then(doc => previewContext(doc, citation));
  });
}

function renderAnswer(result, pending, failed = false, target = byId('answer')) {
    const columns = element('div', '');
    columns.className = 'answer-columns';
    for (const [title, items, supported] of [
      ['有原文依据', result.supported, true],
      ['本次未找到原文依据', pending ? [] : result.missing, false],
    ]) {
      const section = element('section', '');
      section.setAttribute('aria-label', title);
      section.append(element('h3', title));
      const list = element('ul', '');
      for (const item of items) {
        const row = element('li', supported ? '' : item);
        if (supported) {
          row.append(element('h4', item.item));
          if (item.conflict) {
            row.className = 'conflict';
            row.append(element('strong', '来源存在冲突'));
          }
          const differences = item.sources && answerDifferences(item.sources);
          for (const [index, source] of (item.sources || [item]).entries()) {
            const evidence = element('div', '');
            const quote = element('p', '');
            quote.append(differences ? differences[index] : source.text);
            evidence.append(quote,
              link(citationLabel(source.citation), citationHash(source.citation)));
            row.append(evidence);
          }
        }
        list.append(row);
      }
      section.append(items.length ? list : element('p', failed ? '查找未完成，尚不能确定剩余事项。' : pending ? '仍在查找，尚未结束。' : supported ? '本次没有找到可核对的原文。' : '本轮事项清单中的每一项均已找到依据。'));
      columns.append(section);
    }
    target.replaceChildren(...(pending ? [element('p', '正在查找手册…')] : []), columns);
}

function applyAnswerEvent(result, event) {
  if (event.type === 'scope') result.scope = event.scope;
  else if (event.type === 'supported' || event.type === 'conflict') result.supported.push({ ...event.item, conflict: event.type === 'conflict' });
  else if (event.type === 'complete') { result.complete = true; result.missing = event.missing; }
  else if (event.type === 'error') result.error = event.message;
  else throw new Error('查找未完成：收到异常响应，请重试。');
}

function renderSaved(result, panel) {
  renderAnswer(result, !result.complete, !!result.error, panel);
  if (result.error) panel.firstChild.textContent = result.error;
}

function renderHistory() {
  byId('history').replaceChildren(...pastTurns.map(turn => {
    const entry = element('article', '');
    const panel = element('div', '');
    renderSaved(turn.result, panel);
    for (const section of panel.querySelectorAll('[aria-label]')) section.setAttribute('aria-label', section.getAttribute('aria-label') + '（历史）');
    entry.append(element('h3', turn.question));
    if (turn.result.scope) entry.append(element('p', '查询范围：' + turn.result.scope.map(scopeLabel).join('、')));
    entry.append(panel);
    return entry;
  }));
}

let restoredRunningTurn = '';
async function restoreConversation() {
  if (!conversationId) return;
  conversationBusy = true;
  byId('ask').querySelector('button').disabled = true;
  try {
    const turns = await request('/api/conversations/' + encodeURIComponent(conversationId));
    const latest = turns.at(-1);
    if (latest?.status === 'RUNNING') {
      // Keep the current citation links and keyboard focus while waiting for new events.
      const revision = latest.id + '/' + latest.events.length;
      if (revision === restoredRunningTurn) {
        setTimeout(restoreConversation, 500);
        return;
      }
      restoredRunningTurn = revision;
    }
    const restored = turns.map(turn => {
      const result = {supported:[], missing:[]};
      for (const event of turn.events) applyAnswerEvent(result, event);
      if (!result.complete && turn.status !== 'RUNNING') result.error ||= '查找未完成，请重新提问。';
      return {question:turn.question, result};
    });
    const last = restored.pop();
    pastTurns = restored;
    renderHistory();
    if (last) {
      activeQuestion = last.question; activeResult = last.result;
      byId('current-question').textContent = activeQuestion;
      renderSaved(activeResult, byId('answer'));
      if (activeResult.scope) { showQueryScope(activeResult.scope); answeredScope = true; }
    }
    conversationBusy = turns.some(t => t.status === 'RUNNING');
    byId('ask').querySelector('button').disabled = conversationBusy;
    if (conversationBusy) setTimeout(restoreConversation, 500);
  } catch (error) {
    byId('answer').textContent = '无法恢复会话，请刷新重试。' + error.message;
  }
}

function scopeLabel(manual) {
  return manual.filename + ' · ' + versionLabel(manual.version ?? manual.latestAvailableVersion?.number ?? 1);
}

function showQueryScope(manuals) {
  queryScope = manuals;
  byId('scope').replaceChildren(element('h2', '本轮查询范围'),
    element('p', manuals.length ? manuals.map(scopeLabel).join('、') : '暂无可提问的手册。'));
}

function showScope() {
  byId('title').textContent = scopeParam === 'all' ? '全部已就绪手册问答' : '所选手册问答';
  byId('questions').hidden = updateSource();
  byId('ask').querySelector('button').disabled = conversationBusy || scopeQuestionPending || queryScope.length === 0;
}

let latestDetail;
window.addEventListener('hashchange', () => {
  if (scopeMode) showScope();
  else if (latestDetail) showDetail(latestDetail);
  if (location.hash.startsWith('#compare?')) refresh();
});

let listedManuals = [];
function showList(manuals) {
  listedManuals = manuals;
  for (const id of selectedIds) {
    if (!manuals.some(m => m.id === id && states[m.status].searchable)) selectedIds.delete(id);
  }
  byId('ask-selected').disabled = selectedIds.size === 0;
  byId('ask-all').disabled = !manuals.some(m => states[m.status].searchable);
  byId('empty').hidden = manuals.length > 0;
  byId('manuals').replaceChildren(...manuals.map(manual => {
    const row = document.createElement('li');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.setAttribute('aria-label', '选择 ' + manual.filename);
    checkbox.disabled = !states[manual.status].searchable;
    checkbox.checked = selectedIds.has(manual.id);
    checkbox.onchange = () => {
      if (checkbox.checked) selectedIds.add(manual.id); else selectedIds.delete(manual.id);
      byId('ask-selected').disabled = selectedIds.size === 0;
    };
    row.append(checkbox, link(manual.filename, detailUrl(manual.id)), ...actions(manual, true));
    return row;
  }));
}

let poll;
let revision = 0;
async function refresh() {
  clearTimeout(poll);
  const current = ++revision;
  try {
    const data = await request(manualId ? detailApi : endpoint);
    if (current !== revision) return;
    byId('sync-error').textContent = '';
    if (manualId) {
      if (latestDetail?.latestAvailableVersion?.id !== data.latestAvailableVersion?.id) clearSearchResults();
      latestDetail = data;
      showDetail(data);
    } else if (scopeMode) {
      listedManuals = data;
      if (!answeredScope && !scopeQuestionPending) showQueryScope(data.filter(m => states[m.status].searchable && (scopeParam === 'all' || requestedIds.includes(m.id))));
      showScope();
    } else {
      showList(data);
    }
    if ([].concat(data).some(m => m.versions.some(v => states[v.status].pending))) {
      poll = setTimeout(refresh, 300);
    } else if (location.hash.startsWith('#compare?')) {
      poll = setTimeout(refresh, 1500);
    }
  } catch (error) {
    if (current !== revision) return;
    byId('sync-error').textContent = error.message;
    if (error.retryable !== false) poll = setTimeout(refresh, 1000);
  }
}

byId('upload').onsubmit = async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  byId('error').textContent = '';
  try {
    const form = new FormData();
    form.append('file', byId('file').files[0]);
    const manual = await request(endpoint, { method: 'POST', body: form });
    clearTimeout(poll);
    revision++;
    showList([manual, ...listedManuals.filter(item => item.id !== manual.id)]);
    byId('file').value = '';
    poll = setTimeout(refresh, 300);
  } catch (error) {
    byId('error').textContent = error.message;
  } finally {
    button.disabled = false;
  }
};

byId('version-file').onchange = async event => {
  const picker = event.currentTarget;
  const file = picker.files[0];
  if (!file) return;
  const form = new FormData();
  form.append('file', file);
  picker.value = '';
  byId('error').textContent = '';
  try {
    await request(endpoint + '/' + picker.dataset.manualId + '/versions', { method: 'POST', body: form });
    await refresh();
  } catch (error) {
    byId('error').textContent = error.message;
  }
};

function clearSearchResults() {
  byId('matches').replaceChildren();
  byId('ask-query').hidden = true;
}

byId('query').oninput = clearSearchResults;
byId('ask-query').onclick = () => {
  byId('question').value = byId('query').value.trim();
  location.hash = '#ask';
  showDetail(latestDetail);
  byId('question').focus();
  byId('ask').requestSubmit();
};

byId('search').onsubmit = async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  clearSearchResults();
  byId('error').textContent = '';
  const query = byId('query').value.trim();
  await refresh();
  const version = latestDetail.latestAvailableVersion;
  const stillCurrent = () => query === byId('query').value.trim() && version.id === latestDetail.latestAvailableVersion?.id;
  try {
    const passages = await request(detailApi + '/passages?' + new URLSearchParams({ q: query, version: version.number }));
    if (!stillCurrent()) return;
    if (passages.length) {
      byId('matches').replaceChildren(...passages.map(p => element('p', p)));
    } else {
      const limit = byId('question').maxLength;
      const tooLong = query.length > limit;
      const hint = tooLong ? `问题最多 ${limit} 字，请缩短后再试。` : '可以缩短关键词，或直接提问。';
      byId('matches').replaceChildren(element('p', '没有找到包含整段输入的原文。' + hint));
      byId('ask-query').hidden = tooLong;
    }
  } catch (error) {
    if (stillCurrent()) byId('error').textContent = error.message;
  } finally {
    button.disabled = false;
  }
};

byId('ask-selected').onclick = () => { location.href = '/?scope=' + encodeURIComponent([...selectedIds].join(',')) + '#ask'; };
byId('ask-all').onclick = () => { location.href = '/?scope=all#ask'; };
const restoration = restoreConversation();
byId('library').hidden = !!manualId || scopeMode;
byId('detail').hidden = !manualId && !scopeMode;
refresh();
