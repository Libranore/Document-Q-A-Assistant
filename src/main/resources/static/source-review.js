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

// Align complete numeric and Latin tokens so 3 → 30 selects both values in full.
// Other characters are Unicode code points. All resulting offsets index the original UTF-16 text.
function tokens(text) {
  return text.match(/\d+(?:\.\d+)?|[a-zA-Z]+|[零〇一二两三四五六七八九十百千万]+|[^]/gu) || [];
}

function commonTokens(left, right) {
  const matches = [];
  let start = 0, a = left.length, b = right.length;
  while (start < a && start < b && left[start] === right[start]) {
    matches.push([start, start]);
    start++;
  }
  while (a > start && b > start && left[a - 1] === right[b - 1]) { a--; b--; }
  // Bound the LCS table for large rewrites. The unmatched middle then forms one excerpt.
  const rows = a - start, cols = b - start;
  if (rows && cols && rows * cols <= 250000) {
    const width = cols + 1;
    const lengths = new Uint32Array((rows + 1) * width);
    for (let i = rows - 1; i >= 0; i--) {
      for (let j = cols - 1; j >= 0; j--) {
        const k = i * width + j;
        lengths[k] = left[start + i] === right[start + j] ? 1 + lengths[k + width + 1]
          : Math.max(lengths[k + width], lengths[k + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < rows && j < cols) {
      if (left[start + i] === right[start + j]) { matches.push([start + i++, start + j++]); }
      else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1]) i++;
      else j++;
    }
  }
  while (a < left.length) matches.push([a++, b++]);
  return matches;
}

// Each anchor is the same token in all compared versions, at its own original position.
function changedRanges(group) {
  if (group.length === 1 || group.every(s => s.text === group[0].text)) {
    return [group.map(s => ({ start: 0, end: s.text.length }))];
  }
  // Very large passages are compared by line. Bound token count even for generated Markdown.
  const byLine = group.some(s => s.text.length > 16384);
  const words = group.map(s => {
    if (!byLine) return tokens(s.text);
    const lines = s.text.match(/[^\n]*\n|[^\n]+$/g);
    return lines.length > 16384 ? [s.text] : lines;
  });
  let anchors = words[0].map((_, index) => [index]);
  for (const word of words.slice(1)) {
    const matches = commonTokens(anchors.map(a => words[0][a[0]]), word);
    anchors = matches.map(([index, next]) => [...anchors[index], next]);
  }
  const offsets = words.map(word => {
    const positions = [0];
    for (const token of word) positions.push(positions.at(-1) + token.length);
    return positions;
  });
  const changes = [];
  let previous = words.map(() => -1);
  anchors.push(words.map(word => word.length));
  for (const anchor of anchors) {
    if (anchor.some((at, i) => at > previous[i] + 1)) {
      changes.push(anchor.map((at, i) => ({ start: offsets[i][previous[i] + 1], end: offsets[i][at] })));
    }
    previous = anchor;
  }
  return changes;
}

export function differenceTexts(group, contextFor, returnHash) {
  const fragments = group.map(() => document.createDocumentFragment());
  const cursors = group.map(() => 0);
  for (const ranges of changedRanges(group)) {
    const entries = group.map((source, i) => {
      const { start, end } = ranges[i];
      // An insertion has no range on one side. Its passage provides the source context.
      const citation = { ...source.citation,
        start: source.citation.start + (end > start ? start : 0),
        end: source.citation.start + (end > start ? end : source.text.length) };
      return { ...source, quoteStart: source.citation.start, citation };
    });
    group.forEach(({ text }, i) => {
      const { start, end } = ranges[i];
      fragments[i].append(text.slice(cursors[i], start));
      if (start < end) fragments[i].append(previewButton(text.slice(start, end), entries, contextFor, returnHash));
      cursors[i] = end;
    });
  }
  fragments.forEach((fragment, i) => fragment.append(group[i].text.slice(cursors[i])));
  return fragments;
}

function previewButton(label, sources, contextFor, returnHash) {
  const wrap = element('span', '');
  wrap.className = 'difference';
  const trigger = element('button', label);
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
      const selected = source.text.slice(source.citation.start - source.quoteStart, source.citation.end - source.quoteStart);
      entry.append(element('strong', selected), context);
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
  return wrap;
}

function groupPassages(documents) {
  // Match by content across moves. Only use a weaker anchor when it is unique in each version.
  const groups = documents.flatMap(doc => doc.sources.map(source => [source]));
  const shape = text => text.replace(/(?:\d+|[零〇一二两三四五六七八九十百千万]+)/gu, '#');
  // Prefer evidence under the same heading before attempting to match across a section move.
  const keys = [s => JSON.stringify([s.section, s.text]), s => JSON.stringify([s.section, shape(s.text)]),
    s => s.section, s => s.text, s => shape(s.text), s => s.text.length >= 8 && s.text.slice(0, 8),
    s => s.text.length >= 8 && s.text.slice(-8)];
  let remaining = groups;
  for (const keyFor of keys) {
    const buckets = new Map();
    for (const group of remaining) {
      if (group.length === documents.length) continue;
      const key = keyFor(group[0]);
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
      if (group.length === documents.length && group.every(s => s.text === group[0].text && s.section === group[0].section)) continue;
      const fragments = differenceTexts(group, s => s.context(s.citation), returnHash);
      group.forEach((source, index) => differences.set(source, fragments[index]));
    }
  }
  return documents.map(doc => {
    const section = element('section', '');
    section.append(element('h3', doc.filename + ' · ' + versionLabel(doc.version)));
    const body = element('pre', '');
    let cursor = 0;
    for (const source of doc.sources) {
      body.append(doc.text.slice(cursor, source.offset), differences.get(source) ?? source.text);
      cursor = source.offset + source.text.length;
    }
    body.append(doc.text.slice(cursor));
    section.append(body);
    return section;
  });
}

function sectionIndex(sections, offset) {
  let low = 0, high = sections.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sections[mid].start <= offset) low = mid + 1; else high = mid;
  }
  return low - 1;
}

export function previewContext(doc, citation) {
  const { text, passages, sections } = doc;
  const { position, start } = citation;
  const passage = passages[position];
  const index = sectionIndex(sections, passage.start + start);
  const heading = sections[index];
  const from = heading?.start ?? 0;
  const to = Math.max(sections[index + 1]?.start ?? text.length, passage.start + citation.end);
  const excerpts = [text.slice(from, to).trim()];
  // Each ancestor contributes its introduction, ending before its first child.
  let level = heading?.level ?? 0;
  for (let i = index - 1; i >= 0 && level > 1; i--) {
    if (sections[i].level < level) {
      excerpts.push(text.slice(sections[i].start, sections[i + 1].start).trim());
      level = sections[i].level;
    }
  }
  return excerpts.reverse().join('\n\n');
}

export async function renderComparison(panel, query, request, knownManual) {
  const reader = element('section', '');
  reader.setAttribute('aria-label', '版本对照');
  panel.replaceChildren(reader);
  const base = '/api/manuals/' + encodeURIComponent(query.get('manual'));
  try {
    const manual = knownManual ?? await request(base);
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
      const doc = await request(base + '/versions/' + v.number + '/source');
      const { text, passages, sections } = doc;
      const sources = passages.map(({ start, end }, position) => ({
        text: text.slice(start, end), offset: start,
        section: sections[sectionIndex(sections, end - 1)]?.title || '', context: citation => previewContext(doc, citation),
        citation: { manualId: manual.id, filename: manual.filename, version: v.number, position, start: 0 },
      }));
      return { text, sources, version: v.number, filename: v.filename };
    }));
    if (!reader.isConnected) return;
    reader.append(...comparisonTexts(docs, location.hash));
    if (!docs.length) reader.append(element('p', '请选择要阅读的版本。'));
  } catch (error) { reader.append(element('p', error.message)); }
}
