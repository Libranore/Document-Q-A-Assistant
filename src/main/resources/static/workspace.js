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
  byId('search').hidden = !states[manual.status].searchable || location.hash !== '#ask';
}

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
