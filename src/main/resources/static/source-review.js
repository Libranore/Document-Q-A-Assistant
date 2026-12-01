export function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

export function link(text, url) {
  const node = element('a', text);
  node.href = url;
  return node;
}

export function versionLabel(number) {
  return number === 1 ? 'v1（首版）' : 'v' + number;
}

export function citationLabel({filename, version = 1, position}) {
  return filename + ' · ' + versionLabel(version) + ' · 第 ' + (position + 1) + ' 段';
}

export function citationHash({manualId, version = 1, position, start, end}) {
  return `#source-${manualId}-v${version}-${position}-${start}-${end}`;
}

export function compareHash(id, answerVersion) {
  const query = new URLSearchParams({ manual: id });
  if (answerVersion) query.set('answer', answerVersion);
  return '#compare?' + query;
}

// Keep offsets in UTF-16 units, as in the saved citations, but compare whole code points.
function changedSources(sources) {
  const words = sources.map(source => Array.from(source.text));
  const shortest = Math.min(...words.map(word => word.length));
  let prefix = 0, suffix = 0;
  if (words.length > 1) {
    while (prefix < shortest && words.every(word => word[prefix] === words[0][prefix])) prefix++;
    while (prefix + suffix < shortest && words.every(word => word.at(-1 - suffix) === words[0].at(-1 - suffix))) suffix++;
  }
  return sources.map((source, i) => {
    const word = words[i];
    let start = word.slice(0, prefix).join('').length;
    let end = source.text.length - word.slice(word.length - suffix).join('').length;
    // A pure insertion has no character range on the other side. Cite its full passage.
    if (start === end) { start = 0; end = source.text.length; }
    const citation = { ...source.citation, start: source.citation.start + start, end: source.citation.start + end };
    return { ...source, start, end, citation };
  });
}

export function differenceText(group, index, contextFor, returnHash) {
  const sources = changedSources(group);
  const { text, start, end } = sources[index];
  const wrap = element('span', '');
  wrap.className = 'difference';
  const trigger = element('button', text.slice(start, end));
  trigger.className = 'difference-trigger';
  trigger.setAttribute('aria-expanded', 'false');
  const preview = element('span', '');
  preview.className = 'source-preview';
  preview.setAttribute('role', 'region');
  preview.setAttribute('aria-label', '差异出处');
  preview.hidden = true;
  function open() {
    trigger.setAttribute('aria-expanded', 'true');
    preview.hidden = false;
    preview.style.left = '0px';
    const overflow = preview.getBoundingClientRect().right - document.documentElement.clientWidth + 8;
    if (overflow > 0) preview.style.left = -overflow + 'px';
    if (preview.childElementCount) return;
    for (const source of sources) {
      const url = citationHash(source.citation) + (returnHash ? '?' + new URLSearchParams({ from: returnHash }) : '');
      const entry = link(citationLabel(source.citation), url);
      const context = element('span', '正在读取上下文…');
      entry.append(context);
      preview.append(entry);
      Promise.resolve(contextFor(source)).then(value => { context.textContent = value; })
        .catch(error => { context.textContent = error.message; });
    }
  }
  function close() {
    preview.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
  }
  wrap.onmouseenter = trigger.onfocus = trigger.onclick = open;
  wrap.onmouseleave = () => { if (!wrap.contains(document.activeElement)) close(); };
  wrap.onfocusout = event => { if (!wrap.contains(event.relatedTarget)) close(); };
  wrap.onkeydown = event => { if (event.key === 'Escape') { trigger.focus(); close(); } };
  wrap.append(trigger, preview);
  const fragment = document.createDocumentFragment();
  fragment.append(text.slice(0, start), wrap, text.slice(end));
  return fragment;
}

function groupPassages(documents) {
  // Match by content across moves. Only use a weaker anchor when it is unique in each version.
  const groups = documents.flatMap(doc => doc.sources.map(source => [source]));
  let remaining = groups;
  for (const keyFor of [text => text, text => text.replace(/\d+/g, '#'),
    text => text.length >= 8 && text.slice(0, 8), text => text.length >= 8 && text.slice(-8)]) {
    const buckets = new Map();
    for (const group of remaining) {
      const key = keyFor(group[0].text);
      if (!key) continue;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(group);
    }
    const merged = new Set();
    for (const bucket of buckets.values()) {
      if (bucket.length < 2) continue;
      const members = bucket.flat();
      if (new Set(members.map(s => s.citation.version)).size !== members.length) continue;
      bucket.forEach(group => merged.add(group));
      remaining.push(members);
    }
    remaining = remaining.filter(group => !merged.has(group));
  }
  return remaining;
}

function comparisonTexts(documents, returnHash) {
  const differences = new Map();
  if (documents.length > 1) {
    for (const group of groupPassages(documents)) {
      if (group.length === documents.length && group.every(s => s.text === group[0].text)) continue;
      group.forEach((source, index) => differences.set(source, () =>
        differenceText(group, index, s => s.context(), returnHash)));
    }
  }
  return documents.map(doc => {
    const section = element('section', '');
    section.append(element('h3', doc.filename + ' · ' + versionLabel(doc.version)));
    const body = element('pre', '');
    let cursor = 0;
    for (const source of doc.sources) {
      body.append(doc.text.slice(cursor, source.offset), differences.get(source)?.() ?? source.text);
      cursor = source.offset + source.text.length;
    }
    body.append(doc.text.slice(cursor));
    section.append(body);
    return section;
  });
}

export async function renderComparison(panel, query, request) {
  const reader = element('section', '');
  reader.setAttribute('aria-label', '版本对照');
  panel.replaceChildren(reader);
  const base = '/api/manuals/' + encodeURIComponent(query.get('manual'));
  try {
    const manual = await request(base);
    const ready = manual.versions.filter(v => v.status === 'READY');
    const answer = Number(query.get('answer'));
    const selected = new Set(query.has('versions') ? query.get('versions').split(',').map(Number)
      : [manual.latestAvailableVersion?.number]);
    reader.append(element('h2', manual.filename + ' · 版本对照'));
    if (answer) reader.append(element('p', '作答版本 ' + versionLabel(answer)));
    const choices = element('fieldset', '');
    choices.append(element('legend', '选择阅读版本'));
    for (const v of ready) {
      const input = element('input', '');
      input.type = 'checkbox';
      input.checked = selected.has(v.number);
      input.onchange = () => {
        if (input.checked) selected.add(v.number); else selected.delete(v.number);
        query.set('versions', [...selected].join(','));
        location.hash = '#compare?' + query;
      };
      const label = element('label', '');
      const current = v.number === manual.latestAvailableVersion.number ? ' · 最新可用版本' : '';
      label.append(input, versionLabel(v.number) + ' · ' + v.filename + current + (v.archived ? ' · 已归档' : ''));
      choices.append(label);
    }
    reader.append(choices, link('返回提问', '#ask'));
    const docs = await Promise.all(ready.filter(v => selected.has(v.number)).map(async v => {
      const { text, passages } = await request(base + '/versions/' + v.number + '/source');
      const sources = passages.map(({ start, end }, position) => ({
        text: text.slice(start, end), offset: start,
        context: () => text.slice(passages[position - 1]?.start ?? start, passages[position + 1]?.end ?? end),
        citation: { manualId: manual.id, filename: manual.filename, version: v.number, position, start: 0 },
      }));
      return { text, sources, version: v.number, filename: v.filename };
    }));
    if (!reader.isConnected) return;
    reader.append(...comparisonTexts(docs, location.hash));
    if (!docs.length) reader.append(element('p', '请选择要阅读的版本。'));
  } catch (error) { reader.append(element('p', error.message)); }
}
