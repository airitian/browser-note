// 消息箱独立展示层：从「📥 消息箱」笔记 HTML 解析出有序条目并渲染折叠列表。
//
// 设计约束：
//  1) 笔记正文仍是 contenteditable 普通笔记，白名单清洗会剥掉 class/data-*/display，
//     因此折叠态绝不能写进笔记 HTML；这里只读解析、独立 DOM 展示，不污染底层笔记。
//  2) HTML 注释 <!-- msg:id --> 是唯一权威块标记，innerHTML 往返与备份 md 均保留。
//  3) 所有文本走 textContent / escapeHtml；只有 http(s) URL 才生成 <a>，防 XSS。
//  4) 块外自由文本按原位置保留，编辑/删除只动对应 msg:id 块，不重排其余内容。
import { escapeHtml } from './messages.js';

// 新消息时间行含秒（YYYY-MM-DD HH:mm:ss）；兼容旧笔记里只有分钟的 YYYY-MM-DD HH:mm。
const TIME_LINE_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/;
// 注释节点的 nodeValue 不含 <!-- 与 -->，只匹配内部 msg:id
const MARKER_TEXT_RE = /^\s*msg:([A-Za-z0-9][A-Za-z0-9_.-]{0,119})\s*$/;
const ID_DATE_RE = /^(\d{4})(\d{2})(\d{2})/;
const BLOCK_TAGS_RE = /^(DIV|P|LI|UL|OL|H[1-6]|PRE|BLOCKQUOTE|HR|TR|TABLE)$/;
const URL_RE = /https?:\/\/[^\s<>"'（），、。；：！？」』】]+/gi;

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 把一段 HTML 片段转成逐行纯文本：<br> 与块级标签换行，注释忽略，实体自动解码。
export function htmlToLines(htmlFragment) {
  const root = document.createElement('div');
  root.innerHTML = String(htmlFragment == null ? '' : htmlFragment);
  const lines = [];
  let cur = '';
  const flush = () => { lines.push(cur.replace(/\u00a0/g, ' ').trim()); cur = ''; };
  const walk = (node) => {
    if (node.nodeType === 3) {
      // 文本节点内的真实换行（contenteditable 编辑态常见）也按分行处理
      const parts = String(node.nodeValue || '').replace(/\r\n?/g, '\n').split('\n');
      parts.forEach((part, i) => {
        if (i > 0) flush();
        cur += part;
      });
      return;
    }
    if (node.nodeType !== 1) return; // HTML 注释（<!-- msg:id -->）等跳过
    const tag = node.tagName;
    if (tag === 'BR') { flush(); return; }
    const isBlock = BLOCK_TAGS_RE.test(tag);
    if (isBlock) flush();
    for (const child of Array.from(node.childNodes)) walk(child);
    if (isBlock) flush();
  };
  for (const child of Array.from(root.childNodes)) walk(child);
  flush();
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  while (lines.length && !lines[0]) lines.shift();
  return lines;
}

function idFallbackDate(id) {
  const m = ID_DATE_RE.exec(String(id || ''));
  return m ? m[1] + '-' + m[2] + '-' + m[3] : '';
}

// 严格时间行判定：至少 2 行（时间 + 标题）、合法日历日期与时分秒；
// id 自带 YYYYMMDD 前缀时还要求日期一致。2 行块仅在 id 日期前缀与时间日期一致时认作时间行
// （覆盖「仅标题、无正文/原帖/标签」的新消息），否则保留为标题，
// 避免把「2026-12-26 09:00:33」样式的纯时间戳标题误吞为时间行。
function isTimeLine(line, lines, id) {
  if (!line || lines.length < 2 || !TIME_LINE_RE.test(line)) return false;
  const m = TIME_LINE_RE.exec(line);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] == null ? 0 : Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31
    || hour > 23 || minute > 59 || second > 59) return false;
  const dt = new Date(year, month - 1, day);
  if (dt.getFullYear() !== year || dt.getMonth() !== month - 1 || dt.getDate() !== day) return false;
  const idDate = idFallbackDate(id);
  if (idDate && line.slice(0, 10) !== idDate) return false;
  return lines.length >= 3 || !!idDate;
}

function parseMessageBlockNode(node, id) {
  const frag = document.createElement('div');
  frag.appendChild(node.cloneNode(true));
  const raw = htmlToLines(frag.innerHTML);
  let idx = 0;
  while (idx < raw.length && !raw[idx]) idx++;
  const lines = raw.slice(idx);
  let timeText = '';
  let cursor = 0;
  if (isTimeLine(lines[0], lines, id)) {
    timeText = lines[0];
    cursor = 1;
  }
  while (cursor < lines.length && !lines[cursor]) cursor++;
  const title = cursor < lines.length ? lines[cursor] : '(无标题)';
  const bodyLines = [];
  let url = '';
  let tags = '';
  for (const ln of lines.slice(cursor + 1)) {
    if (!ln) continue;
    const um = /^原帖：(.+)$/.exec(ln);
    if (um) { url = um[1].trim(); continue; }
    const tm = /^标签：(.+)$/.exec(ln);
    if (tm) { tags = tm[1].trim(); continue; }
    bodyLines.push(ln);
  }
  return {
    kind: 'message',
    id,
    timeText: timeText || idFallbackDate(id) || '—',
    hasTime: !!timeText,
    title,
    bodyLines,
    url,
    tags,
  };
}

// 按 <!-- msg:id --> 标记切块；块外自由文本聚合成 kind='free' 条目按原位置保留。
export function parseInboxEntries(html) {
  const root = document.createElement('div');
  root.innerHTML = String(html == null ? '' : html);
  const owner = new Map(); // 顶层节点 -> msg id
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_COMMENT, null);
  for (let c = walker.nextNode(); c; c = walker.nextNode()) {
    const m = MARKER_TEXT_RE.exec((c.nodeValue || '').trim());
    if (!m) continue;
    let top = c;
    while (top.parentNode && top.parentNode !== root) top = top.parentNode;
    if (top.parentNode !== root || owner.has(top)) continue;
    owner.set(top, m[1]);
  }
  const entries = [];
  let freeLines = [];
  const flushFree = () => {
    if (freeLines.length) entries.push({ kind: 'free', lines: freeLines });
    freeLines = [];
  };
  for (const node of Array.from(root.childNodes)) {
    if (owner.has(node)) {
      flushFree();
      entries.push(parseMessageBlockNode(node, owner.get(node)));
    } else {
      const frag = document.createElement('div');
      frag.appendChild(node.cloneNode(true));
      freeLines.push(...htmlToLines(frag.innerHTML));
    }
  }
  flushFree();
  return entries;
}

// 定位 msg:id 标记所在的最内层 <div>...</div> 原文区间（支持嵌套 div）。
// 直接返回原文切片，避免整篇 innerHTML 序列化对用户手写内容造成无谓改动。
function locateMarkerBlock(html, id) {
  const s = String(html == null ? '' : html);
  const markerRe = new RegExp('<!--\\s*msg:' + escapeRegExp(id) + '\\s*-->');
  const m = markerRe.exec(s);
  if (!m) return null;
  const markerStart = m.index;
  const markerEnd = markerStart + m[0].length;
  const tagRe = /<\/?div\b[^>]*>/gi;
  // 向后找包裹该标记的最近闭合 </div>
  tagRe.lastIndex = markerEnd;
  let depth = 0;
  let end = -1;
  let t;
  while ((t = tagRe.exec(s)) !== null) {
    if (/^<\/div/i.test(t[0])) {
      depth--;
      if (depth < 0) { end = tagRe.lastIndex; break; }
    } else depth++;
  }
  if (end < 0) return null;
  // 向前找与之匹配的 <div> 起点
  tagRe.lastIndex = 0;
  const opens = [];
  while ((t = tagRe.exec(s)) !== null && t.index < markerStart) {
    if (/^<\/div/i.test(t[0])) opens.pop();
    else opens.push(t.index);
  }
  if (!opens.length) return null;
  const tail = s.slice(end - 6, end);
  const closing = /^<\/div>$/i.test(tail) ? tail : '';
  return {
    start: opens[opens.length - 1], end, contentEnd: end - closing.length,
    markerStart, markerEnd, markerText: m[0],
  };
}

// 整块移除指定消息（含注释标记与时间行），其余内容逐字保留。
export function removeMessageBlock(html, id) {
  const s = String(html == null ? '' : html);
  const r = locateMarkerBlock(s, id);
  return r ? s.slice(0, r.start) + s.slice(r.end) : s;
}

// 只替换指定块内标记行之后的内容，保留 <!-- msg:id --> 与原有时间行；
// lines 为编辑后的纯文本行（自动转义），不以整篇笔记重排实现。
export function replaceMessageBlockContent(html, id, lines) {
  const s = String(html == null ? '' : html);
  const r = locateMarkerBlock(s, id);
  if (!r) return s;
  const original = htmlToLines(s.slice(r.markerEnd, r.contentEnd));
  const keepTime = isTimeLine(original[0], original, id) ? original[0] : '';
  const nextLines = [];
  if (keepTime) nextLines.push(keepTime);
  for (const ln of lines || []) {
    const t = String(ln == null ? '' : ln).trim();
    if (t) nextLines.push(escapeHtml(t));
  }
  const rebuilt = r.markerText + '<br>' + nextLines.join('<br>');
  // 保留原块的 </div> 闭合标签，避免破坏笔记 DOM 结构
  return s.slice(0, r.markerStart) + rebuilt + s.slice(r.contentEnd);
}

// 编辑态初始文本：标题 + 正文 + 原帖 + 标签（时间行由 replaceMessageBlockContent 保留，不交给用户编辑）
export function composeEditableText(entry) {
  const lines = [entry.title, ...(entry.bodyLines || [])];
  if (entry.url) lines.push('原帖：' + entry.url);
  if (entry.tags) lines.push('标签：' + entry.tags);
  return lines.join('\n');
}

// 纯文本安全渲染：仅 http(s) URL 生成 <a target="_blank" rel="noopener noreferrer">，
// javascript: / data: 等协议一律作为普通文字，杜绝 XSS。
export function appendSafeTextWithLinks(el, text) {
  const s = String(text == null ? '' : text);
  URL_RE.lastIndex = 0;
  let last = 0;
  let m;
  while ((m = URL_RE.exec(s)) !== null) {
    let url = m[0];
    while (/[.,;:!?)]$/.test(url)) url = url.slice(0, -1);
    if (m.index > last) el.appendChild(document.createTextNode(s.slice(last, m.index)));
    if (url) {
      const a = document.createElement('a');
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = url;
      el.appendChild(a);
    }
    last = m.index + url.length;
    URL_RE.lastIndex = last;
  }
  if (last < s.length) el.appendChild(document.createTextNode(s.slice(last)));
}

function actionButton(text, cls, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'tool-btn ' + cls;
  btn.textContent = text;
  btn.onclick = onClick;
  return btn;
}

function buildDetail(entry, editingId, handlers) {
  const box = document.createElement('div');
  box.className = 'inbox-detail';
  if (editingId === entry.id) {
    const edit = document.createElement('div');
    edit.className = 'inbox-edit-area';
    edit.setAttribute('contenteditable', 'true');
    edit.setAttribute('spellcheck', 'false');
    edit.textContent = composeEditableText(entry);
    const bar = document.createElement('div');
    bar.className = 'inbox-actions';
    bar.append(
      actionButton('保存', 'inbox-save-btn', () => handlers.onSaveEdit(entry.id, edit)),
      actionButton('取消', 'inbox-cancel-btn', () => handlers.onCancelEdit()),
    );
    box.append(edit, bar);
    return box;
  }
  for (const ln of entry.bodyLines || []) {
    const p = document.createElement('div');
    p.className = 'inbox-detail-line';
    appendSafeTextWithLinks(p, ln);
    box.appendChild(p);
  }
  if (entry.url) {
    const p = document.createElement('div');
    p.className = 'inbox-detail-line';
    p.appendChild(document.createTextNode('原帖：'));
    if (/^https?:\/\//i.test(entry.url)) {
      const a = document.createElement('a');
      a.href = entry.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = entry.url;
      p.appendChild(a);
    } else {
      p.appendChild(document.createTextNode(entry.url));
    }
    box.appendChild(p);
  }
  if (entry.tags) {
    const p = document.createElement('div');
    p.className = 'inbox-detail-line inbox-tags';
    p.textContent = '标签：' + entry.tags;
    box.appendChild(p);
  }
  const bar = document.createElement('div');
  bar.className = 'inbox-actions';
  bar.append(
    actionButton('编辑', 'inbox-edit-btn', () => handlers.onEdit(entry.id)),
    actionButton('删除', 'inbox-del-btn', () => handlers.onDelete(entry.id)),
  );
  box.appendChild(bar);
  return box;
}

// 渲染折叠列表：上方小字时间 → 可点标题（toggle）→ 展开详情（含编辑/删除）。
export function renderInboxEntries(listEl, entries, opts = {}) {
  if (!listEl) return;
  const expandedIds = opts.expandedIds instanceof Set ? opts.expandedIds : new Set();
  const editingId = opts.editingId || '';
  const handlers = {
    onEdit: typeof opts.onEdit === 'function' ? opts.onEdit : () => {},
    onCancelEdit: typeof opts.onCancelEdit === 'function' ? opts.onCancelEdit : () => {},
    onSaveEdit: typeof opts.onSaveEdit === 'function' ? opts.onSaveEdit : () => {},
    onDelete: typeof opts.onDelete === 'function' ? opts.onDelete : () => {},
  };
  const onToggle = typeof opts.onToggle === 'function' ? opts.onToggle : () => {};
  listEl.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (const entry of entries) {
    if (entry.kind === 'free') {
      const free = document.createElement('div');
      free.className = 'inbox-free';
      for (const ln of entry.lines) {
        const p = document.createElement('div');
        p.className = 'inbox-free-line';
        p.textContent = ln;
        free.appendChild(p);
      }
      frag.appendChild(free);
      continue;
    }
    const row = document.createElement('div');
    row.className = 'inbox-item' + (expandedIds.has(entry.id) ? ' expanded' : '');
    row.setAttribute('data-msg-id', entry.id);
    const timeEl = document.createElement('div');
    timeEl.className = 'inbox-item-time';
    timeEl.textContent = entry.timeText;
    const titleEl = document.createElement('div');
    titleEl.className = 'inbox-item-title';
    titleEl.textContent = entry.title;
    titleEl.setAttribute('role', 'button');
    titleEl.setAttribute('tabindex', '0');
    titleEl.onclick = () => onToggle(entry.id);
    titleEl.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle(entry.id); }
    };
    row.append(timeEl, titleEl);
    if (expandedIds.has(entry.id)) row.appendChild(buildDetail(entry, editingId, handlers));
    frag.appendChild(row);
  }
  listEl.appendChild(frag);
}
