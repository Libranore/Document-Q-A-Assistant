const byId = id => document.getElementById(id);
const manualId = new URLSearchParams(location.search).get('manual');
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

async function request(url, options) {
  const response = await fetch(url, { cache: 'no-store', ...options });
  if (!response.ok) {
    const error = new Error({
      400: '请使用 UTF-8 编码的 Markdown 文件，或检查输入内容。',
      404: '找不到这份手册。', 409: '手册仍在处理。', 413: '文件超过 5 MB。',
      502: '模型服务暂时无法提供可核对的回答，请重试。',
      503: '请先按 README 配置在线模型，再重启工作区。',
    }[response.status] || '请求失败，请稍后重试。');
    error.retryable = response.status >= 500;
    throw error;
  }
  return response.json();
}

function showDetail(manual) {
  byId('title').textContent = manual.filename;
  document.title = manual.filename + ' · 项目手册';
  byId('state').replaceChildren(...actions(manual));
  const asking = states[manual.status].searchable && location.hash === '#ask';
  byId('questions').hidden = !asking;
  byId('search').hidden = !asking;
  byId('results').hidden = !asking;
  const source = location.hash.match(/^#source-(\d+)-(\d+)-(\d+)$/);
  byId('source').hidden = !source;
  if (source) showSource(Number(source[1]), Number(source[2]), Number(source[3]));
}

async function showSource(position, start, end) {
  const hash = location.hash;
  const panel = byId('source');
  panel.textContent = '正在打开引用原文…';
  try {
    const passages = await request(detailApi + '/source/' + position);
    if (location.hash !== hash) return;
    panel.replaceChildren(element('h2', '引用原文'), ...passages.map(p => {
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

byId('ask').onsubmit = async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  const question = byId('question').value.trim();
  if (!question) { byId('answer').textContent = '请输入问题。'; return; }
  button.disabled = true;
  const answer = byId('answer');
  answer.textContent = '正在查找手册…';
  try {
    const result = await request(detailApi + '/questions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question }),
    });
    const columns = element('div', '');
    columns.className = 'answer-columns';
    for (const [title, items, supported] of [
      ['有原文依据', result.supported, true],
      ['本次未找到原文依据', result.missing, false],
    ]) {
      const section = element('section', '');
      section.setAttribute('aria-label', title);
      section.append(element('h3', title));
      const list = element('ul', '');
      for (const item of items) {
        const row = element('li', supported ? '' : item);
        if (supported) {
          const { position, start, end } = item.citation;
          row.append(element('h4', item.item), element('p', item.text),
            link(latestDetail.filename + ' · 第 ' + (position + 1) + ' 段', `#source-${position}-${start}-${end}`));
        }
        list.append(row);
      }
      section.append(items.length ? list : element('p', supported ? '本次没有找到可核对的原文。' : '没有待确认的事项。'));
      columns.append(section);
    }
    answer.replaceChildren(columns);
  } catch (error) {
    answer.textContent = error.message;
  } finally {
    button.disabled = false;
  }
};

let latestDetail;
window.addEventListener('hashchange', () => {
  if (latestDetail) showDetail(latestDetail);
});

let listedManuals = [];
function showList(manuals) {
  listedManuals = manuals;
  byId('empty').hidden = manuals.length > 0;
  byId('manuals').replaceChildren(...manuals.map(manual => {
    const row = document.createElement('li');
    row.append(link(manual.filename, detailUrl(manual.id)), ...actions(manual));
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

byId('search').onsubmit = async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  byId('results').replaceChildren();
  byId('error').textContent = '';
  try {
    const passages = await request(detailApi + '/passages?' + new URLSearchParams({ q: byId('query').value }));
    byId('results').replaceChildren(...(passages.length ? passages : ['没有找到匹配的原文。']).map(p => element('p', p)));
  } catch (error) {
    byId('error').textContent = error.message;
  } finally {
    button.disabled = false;
  }
};

byId('library').hidden = !!manualId;
byId('detail').hidden = !manualId;
refresh();
