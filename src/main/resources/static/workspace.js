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

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function link(text, url) {
  const node = element('a', text);
  node.href = url;
  return node;
}

function state(manual) {
  const badge = element('span', states[manual.status].label);
  badge.className = 'status';
  badge.dataset.ready = !!states[manual.status].searchable;
  return badge;
}

function actions(manual) {
  if (states[manual.status].retryable) {
    const retry = element('button', '重试');
    retry.onclick = async () => {
      retry.disabled = true;
      byId('error').textContent = '';
      try {
        await request(endpoint + '/' + manual.id + '/retry', { method: 'POST' });
      } catch (error) {
        byId('error').textContent = error.message;
      } finally {
        retry.disabled = false;
        await refresh();
      }
    };
    return [state(manual), retry];
  }
  return states[manual.status].searchable
    ? [state(manual), link('提问', detailUrl(manual.id) + '#ask')] : [state(manual)];
}

async function request(url, options, onEvent) {
  const response = await fetch(url, { cache: 'no-store', ...options });
  if (!response.ok) {
    const error = new Error({
      400: '请使用 UTF-8 编码的 Markdown 文件，或检查输入内容。',
      404: '找不到这份手册。', 409: '手册仍在处理，或会话中的上一问尚未结束。', 413: '文件超过 5 MB。',
      502: '模型服务暂时无法提供可核对的回答，请重试。',
      503: '请先按 README 配置在线模型，再重启工作区。',
    }[response.status] || '请求失败，请稍后重试。');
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

function showDetail(manual) {
  byId('title').textContent = manual.filename;
  document.title = manual.filename + ' · 项目手册';
  byId('state').replaceChildren(...actions(manual));
  const asking = states[manual.status].searchable && location.hash === '#ask';
  const searching = states[manual.status].searchable && location.hash === '#search';
  if (states[manual.status].searchable && !searching) {
    byId('state').append(link('按关键词查原文', '#search'));
  }
  showQueryScope([manual]);
  byId('questions').hidden = !asking;
  byId('search').hidden = !searching;
  byId('results').hidden = !searching;
  const source = location.hash.match(/^#source-(?:([0-9a-f-]{36})-)?(\d+)-(\d+)-(\d+)$/);
  byId('source').hidden = !source;
  if (source) showSource(Number(source[2]), Number(source[3]), Number(source[4]), source[1] || manualId);
}

async function showSource(position, start, end, sourceId = manualId) {
  const hash = location.hash;
  const panel = byId('source');
  panel.textContent = '正在打开引用原文…';
  try {
    const passages = await request(endpoint + '/' + encodeURIComponent(sourceId) + '/source/' + position);
    const sourceManual = scopeMode ? await request(endpoint + '/' + encodeURIComponent(sourceId)) : null;
    if (location.hash !== hash) return;
    panel.replaceChildren(element('h2', sourceManual ? sourceManual.filename + ' · 引用原文' : '引用原文'), ...passages.map(p => {
      const paragraph = element('p', p.text);
      if (p.position === position) {
        if (start >= end || end > p.text.length) throw new Error('找不到引用的原文位置。');
        const lineStart = p.text.lastIndexOf('\n', start - 1) + 1;
        const newline = p.text.indexOf('\n', end);
        const lineEnd = newline === -1 ? p.text.length : newline;
        const longLine = lineEnd - lineStart > 1000;
        const from = longLine ? start : lineStart;
        const to = longLine ? end : lineEnd;
        paragraph.replaceChildren(p.text.slice(0, from), element('mark', p.text.slice(from, to)), p.text.slice(to));
      }
      return paragraph;
    }), link('返回提问', '#ask'));
    panel.querySelector('mark').scrollIntoView({ block: 'center' });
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
    if (scopeMode && scopeParam === 'all') {
      showQueryScope((await request(endpoint)).filter(m => states[m.status].searchable));
      if (!queryScope.length) throw new Error('暂无可提问的手册。');
    }
    await request(scopeMode ? '/api/questions' : detailApi + '/questions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(scopeMode ? { question, conversationId, manualIds: scopeParam === 'all' ? queryScope.map(m => m.id) : requestedIds } : { question, conversationId }),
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
          if (item.sources) {
            row.className = 'conflict';
            row.append(element('strong', '来源存在冲突'));
          }
          for (const source of item.sources || [item]) {
            const { manualId: sourceId, filename, position, start, end } = source.citation;
            const evidence = element('div', '');
            evidence.append(element('p', source.text),
              link(filename + ' · 第 ' + (position + 1) + ' 段', `#source-${sourceId}-${position}-${start}-${end}`));
            row.append(evidence);
          }
        }
        list.append(row);
      }
      section.append(items.length ? list : element('p', failed ? '查找未完成，尚不能确定剩余事项。' : pending ? '仍在查找，尚未结束。' : supported ? '本次没有找到可核对的原文。' : '没有待确认的事项。'));
      columns.append(section);
    }
    target.replaceChildren(...(pending ? [element('p', '正在查找手册…')] : []), columns);
}

function applyAnswerEvent(result, event) {
  if (event.type === 'scope') result.scope = event.scope;
  else if (event.type === 'supported' || event.type === 'conflict') result.supported.push(event.item);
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
    if (turn.result.scope) entry.append(element('p', '查询范围：' + turn.result.scope.map(m => m.filename).join('、')));
    entry.append(panel);
    return entry;
  }));
}

async function restoreConversation() {
  if (!conversationId) return;
  conversationBusy = true;
  byId('ask').querySelector('button').disabled = true;
  try {
    const turns = await request('/api/conversations/' + encodeURIComponent(conversationId));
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

function showQueryScope(manuals) {
  queryScope = manuals;
  byId('scope').replaceChildren(element('h2', '本轮查询范围'),
    element('p', manuals.length ? manuals.map(m => m.filename).join('、') : '暂无可提问的手册。'));
}

function showScope() {
  byId('title').textContent = scopeParam === 'all' ? '全部已就绪手册问答' : '所选手册问答';
  const source = location.hash.match(/^#source-([0-9a-f-]{36})-(\d+)-(\d+)-(\d+)$/);
  byId('questions').hidden = !!source;
  byId('source').hidden = !source;
  byId('ask').querySelector('button').disabled = conversationBusy || scopeQuestionPending || queryScope.length === 0;
  if (source) showSource(Number(source[2]), Number(source[3]), Number(source[4]), source[1]);
}

let latestDetail;
window.addEventListener('hashchange', () => {
  if (scopeMode) showScope();
  else if (latestDetail) showDetail(latestDetail);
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
    row.append(checkbox, link(manual.filename, detailUrl(manual.id)), ...actions(manual));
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
      latestDetail = data;
      showDetail(data);
    } else if (scopeMode) {
      if (!answeredScope && !scopeQuestionPending) showQueryScope(data.filter(m => states[m.status].searchable && (scopeParam === 'all' || requestedIds.includes(m.id))));
      showScope();
    } else {
      showList(data);
    }
    if ([].concat(data).some(m => states[m.status].pending)) {
      poll = setTimeout(refresh, 300);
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
  try {
    const passages = await request(detailApi + '/passages?' + new URLSearchParams({ q: query }));
    if (query !== byId('query').value.trim()) return;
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
    if (query === byId('query').value.trim()) byId('error').textContent = error.message;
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
