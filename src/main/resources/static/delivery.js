const project = '/api/projects/payment-replay';
const $ = id => document.getElementById(id);
const locationQuery = () => new URLSearchParams(location.search);
const node = (tag, text) => Object.assign(document.createElement(tag), {textContent: text});
let conversationId = locationQuery().get('conversation');

async function api(path, method = 'GET', data) {
  const response = await fetch(project + path, {
    method, cache: 'no-store', headers: data ? {'Content-Type': 'application/json'} : {},
    body: data ? JSON.stringify(data) : undefined
  });
  if (!response.ok) throw Object.assign(new Error(), {status: response.status});
  if (method !== 'DELETE') return response.json();
}

function displayConversation(conversation) {
  conversationId = conversation.id;
  history.replaceState(null, '', '?conversation=' + encodeURIComponent(conversationId));
  const cards = conversation.turns.map(turn => {
    const card = document.createElement('article');
    card.append(node('h2', turn.question), node('p', turn.answer));
    const links = document.createElement('nav');
    for (const citation of turn.citations) {
      const link = node('a', citation.title);
      link.href = '?' + new URLSearchParams({source: citation.id, snapshot: turn.snapshot});
      link.target = '_blank';
      link.rel = 'noopener';
      links.append(link);
    }
    const detail = document.createElement('details');
    detail.append(node('summary', '运行记录'), node('p',
      '运行 ' + turn.run.id + ' · 工具预算 ' + turn.run.used + '/' + turn.run.budget + ' · ' + turn.run.stop));
    for (const step of turn.run.steps) {
      detail.append(node('p', step.kind + ' · ' + (step.evidence.join('、') || '无可读结果') + ' · ' + step.millis + ' ms'));
    }
    card.append(links, detail);
    return card;
  });
  $('turns').replaceChildren(...cards);
  if (conversation.turns.length) $('snapshot').value = conversation.turns.at(-1).snapshot;
}

async function enter(member) {
  $('login').hidden = true;
  $('session').hidden = false;
  $('identity').textContent = member === 'reviewer' ? '评审成员' : '沙箱成员';
  const params = locationQuery();
  if (params.has('source')) {
    const source = await api('/evidence/' + encodeURIComponent(params.get('source')) +
      '?' + new URLSearchParams({snapshot: params.get('snapshot') || 'approved'}));
    $('source').replaceChildren(node('h2', source.title), node('p', source.scope + ' · ' + source.version + ' · ' + source.location),
      node('blockquote', source.text));
    $('source').hidden = false;
  } else {
    if (conversationId) displayConversation(await api('/conversations/' + encodeURIComponent(conversationId)));
    $('inquiry').hidden = false;
  }
}

function showError(error) {
  $('error').textContent = error.status === 401 ? '请使用有效的成员账号和密码进入项目。'
    : error.status === 404 ? '当前无法查看该资料或会话。' : '请求失败，请重试。';
}

function handle(id, event, action) {
  $(id).addEventListener(event, async e => {
    e.preventDefault();
    const controls = [...document.querySelectorAll('button,input,select')];
    controls.forEach(el => el.disabled = true);
    $('error').textContent = '';
    try { await action(); } catch (error) {
      if (error.status === 409 && conversationId) {
        try {
          displayConversation(await api('/conversations/' + encodeURIComponent(conversationId)));
          $('error').textContent = '会话已有新回答。请核对更新后的对话，再发送问题。';
        } catch (refreshError) { showError(refreshError); }
      } else showError(error);
    }
    finally { controls.forEach(el => el.disabled = false); $('status').textContent = ''; }
  });
}
handle('login', 'submit', async () => {
  const {member} = await api('/session', 'POST', {member: $('member').value, password: $('password').value});
  $('password').value = '';
  await enter(member);
});
handle('logout', 'click', async () => { await api('/session', 'DELETE'); location.replace('/delivery.html'); });
handle('new', 'click', () => location.assign('/delivery.html'));
handle('misquoted', 'click', async () => displayConversation(await api('/misquoted', 'POST', {})));
handle('ask', 'submit', async () => {
  $('status').textContent = '正在核对可读的原文和记录…';
  const conversation = await api('/questions', 'POST', {
    question: $('question').value, conversationId, snapshot: $('snapshot').value
  });
  displayConversation(conversation);
  $('question').value = '';
});

window.addEventListener('pageshow', async event => {
  if (event.persisted) { location.reload(); return; }
  try {
    const {member} = await api('/session');
    await enter(member);
  } catch (error) {
    if (error.status === 401) $('login').hidden = false;
    else if (error.status === 404 && $('session').hidden)
      $('error').textContent = '本服务尚未启用支付项目历史回放。启动配置见 README。';
    else showError(error);
  }
});
