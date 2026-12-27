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

function buildDetail(entry, editingId, handlers, confirmDeleteId) {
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
  if (confirmDeleteId && confirmDeleteId === entry.id) {
    // 行内二次确认（v0.6.9）：不再弹原生 confirm 大框，按钮原地变成「取消 / 确认删除」
    bar.append(
      actionButton('取消', 'inbox-del-cancel-btn', () => handlers.onCancelDelete(entry.id)),
      actionButton('确认删除', 'inbox-del-btn confirm', () => handlers.onDelete(entry.id)),
    );
  } else {
    bar.append(
      actionButton('编辑', 'inbox-edit-btn', () => handlers.onEdit(entry.id)),
      actionButton('删除', 'inbox-del-btn', () => handlers.onDelete(entry.id)),
    );
  }
  box.appendChild(bar);
  return box;
}

// ===== 展示层类型分组（v0.6.6）：一级组 + 羊毛二级类目 =====
// 约束：只做展示层计算/排序/分组，绝不写回笔记 HTML，也不改备份与同步链路。
// 依据优先级：标题前导【前缀】（推送端 12 类前缀，含【站点 · category】后的第二个前缀）→ tags → category 兜底 → 其他。
// 抽奖归属羊毛（v0.6.6）：羊毛二级类目为 免费资源 / Token 额度 / 服务器 / 限量 / 抽奖。
export const GROUP_ORDER = ['羊毛', '好价', '热议', '新模型', '服务', '其他'];
export const WOOL_SUBS = ['免费资源', 'Token 额度', '服务器', '限量', '抽奖'];
const ALL = '全部';

// 归一化 token：小写并去掉空白，让「Token 额度」「token额度」「TOKEN」同口径匹配
function normToken(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/\s+/g, '');
}
// ASCII 关键词按整词匹配（避免站点名里的 'hot' 误命中热议），中文关键词按包含匹配
function tokMatch(tok, key) {
  return /^[a-z0-9-]+$/.test(key) ? tok === key : tok.includes(key);
}

// 规则顺序即优先级：具体类型在前，泛化词在后。
// 注册成功 → 抽奖 → 限量 → Token 额度 → 服务器 → 羊毛 → 红包 → 域名 → 好价 → 热议 → 新模型
const KIND_RULES = [
  { keys: ['注册成功', '控制台地址'], group: '服务', badge: '注册成功' },
  { keys: ['抽奖', 'lottery', 'giveaway'], group: '羊毛', sub: '抽奖' },
  { keys: ['限量'], group: '羊毛', sub: '限量' },
  { keys: ['token', 'tokens', '注册领额度', '注册额度', '领额度', 'credits', 'registration'], group: '羊毛', sub: 'Token 额度' },
  { keys: ['服务器', 'vps', '容器', '沙盒', 'server'], group: '羊毛', sub: '服务器' },
  { keys: ['羊毛', '免费资源', '免费', '限免', '兑换码', 'freebie'], group: '羊毛', sub: '免费资源' },
  { keys: ['红包', '立减', '支付券'], group: '好价', badge: '红包' },
  { keys: ['域名', '证书', 'ssl'], group: '好价', badge: '域名' },
  { keys: ['好价', '神价', '历史低价', '优惠', 'deal', 'good-price', 'goodprice', 'discount'], group: '好价' },
  { keys: ['热议', 'hot', '话题'], group: '热议' },
  { keys: ['新模型', '新工具', '模型发布', 'release', 'newmodel'], group: '新模型' },
];

// 标题前导【】段：真实笔记标题是「【站点 · category】title」，title 自带 12 类前缀时
// 会形成「【Linux.do · deal】【羊毛】…」。必须收集全部前导前缀段再按规则优先级匹配，
// 否则 category=deal 会先命中好价，把【羊毛】误分。最多取 4 段，避免正文里的【】干扰。
function leadingPrefixTokens(title) {
  const out = [];
  let rest = String(title || '').trim();
  for (let i = 0; i < 4 && /^【/.test(rest); i++) {
    const end = rest.indexOf('】');
    if (end < 0) break;
    const inner = rest.slice(1, end);
    if (/[·・•]/.test(inner)) {
      // 多段前缀（如「Linux.do · deal」）逐段识别，不拼回整串，避免长串误命中
      for (const seg of inner.split(/[·・•]/)) out.push(seg);
    } else if (inner) {
      out.push(inner);
    }
    rest = rest.slice(end + 1).trimStart();
  }
  return out;
}

// 识别单条消息的分组：只读 entry.title / entry.tags，纯函数，不改 entry。
// 关键：推送端第 2/4/5 类都用【羊毛】前缀、只在 tags 里写细分，因此必须「先收集全部 token，
// 再按规则优先级（具体→泛化）匹配」，不能按「前缀先、tags 后」的先后顺序短路。
export function classifyInboxEntry(entry) {
  if (!entry || entry.kind !== 'message') return { group: '其他' };
  const tokens = leadingPrefixTokens(entry.title);
  for (const t of String(entry.tags || '').split(/[,，、;；/|\s]+/)) tokens.push(t);
  const norm = tokens.map(normToken).filter(Boolean);
  for (const rule of KIND_RULES) {
    for (const k of rule.keys) {
      if (!norm.some((tok) => tokMatch(tok, k))) continue;
      const out = { group: rule.group };
      if (rule.sub) out.sub = rule.sub;
      if (rule.badge) out.badge = rule.badge;
      return out;
    }
  }
  return { group: '其他' };
}

// 顶部计数与 chips 用：与筛选无关的全量统计（自由文本不计入消息条数）
export function summarizeInbox(entries) {
  const counts = new Map();
  const subCounts = new Map();
  let total = 0;
  for (const e of entries || []) {
    if (!e || e.kind !== 'message') continue;
    total++;
    const c = classifyInboxEntry(e);
    counts.set(c.group, (counts.get(c.group) || 0) + 1);
    if (c.group === '羊毛' && c.sub) subCounts.set(c.sub, (subCounts.get(c.sub) || 0) + 1);
  }
  const groups = GROUP_ORDER.filter((g) => counts.has(g)).map((g) => ({ key: g, count: counts.get(g) }));
  const woolSubs = WOOL_SUBS.filter((s) => subCounts.has(s)).map((s) => ({ key: s, count: subCounts.get(s) }));
  return { total, groups, woolSubs };
}

// 旧消息块没有时间行时，timeText 只有 id 日期前缀兜底（YYYY-MM-DD），同一天内全部并列，
// 排序只能保持写入顺序（旧→新）。推送 id 形如 YYYYMMDD-HHmm-xxx，可还原到分钟作为
// 同一天内的排序依据；没有 HHmm 的 id 退化为当天 00:00:00。
function idTimeSortKey(id) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(?:-|$)/.exec(String(id || ''));
  if (!m) return '';
  const hh = Number(m[4]);
  const mm = Number(m[5]);
  if (hh > 23 || mm > 59) return '';
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:00`;
}

function sortTime(entry) {
  const t = entry && entry.timeText;
  if (!t || t === '—') return '';
  if (t.length === 16) return t + ':00'; // YYYY-MM-DD HH:mm 旧时间行补秒，保证定长可比
  if (t.length > 10) return t; // 完整时间行 YYYY-MM-DD HH:mm:ss
  const k = idTimeSortKey(entry && entry.id);
  if (k && k.slice(0, 10) === t) return k;
  return t + ' 00:00:00';
}
// 组内/二级类目内按时间倒序（最新在上）；无时间条的排最后，保持原有相对顺序
function cmpTimeDesc(a, b) {
  const ka = sortTime(a);
  const kb = sortTime(b);
  if (ka === kb) return 0;
  return ka < kb ? 1 : -1;
}

// 组装展示结构：[{ key, count, items:[{entry, sub, badge}], subs:[{key, items}], free:[] }]
// groupFilter / subFilter 仅影响返回的分组（不影响 summarizeInbox 的计数）。
export function buildInboxGroups(entries, opts = {}) {
  const groupFilter = opts.groupFilter || ALL;
  const subFilter = opts.subFilter || ALL;
  const buckets = new Map();
  const freeList = [];
  for (const e of entries || []) {
    if (!e) continue;
    if (e.kind === 'free') { freeList.push(e); continue; }
    if (e.kind !== 'message') continue;
    const c = classifyInboxEntry(e);
    let b = buckets.get(c.group);
    if (!b) { b = []; buckets.set(c.group, b); }
    b.push({ entry: e, sub: c.sub || '', badge: c.badge || '' });
  }
  const groups = [];
  for (const key of GROUP_ORDER) {
    const items = buckets.get(key) || [];
    const free = key === '其他' ? freeList : [];
    if (!items.length && !free.length) continue;
    if (groupFilter !== ALL && groupFilter !== key) continue;
    items.sort((a, b) => cmpTimeDesc(a.entry, b.entry));
    const g = {
      key,
      count: items.length + free.length,
      items,
      subs: [],
      free,
    };
    if (key === '羊毛') {
      for (const s of WOOL_SUBS) {
        const arr = items.filter((it) => it.sub === s);
        if (arr.length) g.subs.push({ key: s, items: arr });
      }
      if (subFilter !== ALL) g.subs = g.subs.filter((s) => s.key === subFilter);
    }
    groups.push(g);
  }
  return groups;
}

function span(cls, text) {
  const el = document.createElement('span');
  el.className = cls;
  el.textContent = text;
  return el;
}

function keyActivate(el, fn) {
  el.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); }
  };
}

// 渲染折叠列表：一级组头 →（羊毛）二级类目头 → 条目（时间 → 可选徽标 → 标题 → 展开详情）。
// opts 扩展：groupFilter / subFilter / collapsedGroups / collapsedSubs / onToggleGroup / onToggleSub。
// 不传这些选项时等价于「全部展开、全部显示」，兼容既有调用方与测试。
export function renderInboxEntries(listEl, entries, opts = {}) {
  if (!listEl) return;
  const expandedIds = opts.expandedIds instanceof Set ? opts.expandedIds : new Set();
  const editingId = opts.editingId || '';
  const collapsedGroups = opts.collapsedGroups instanceof Set ? opts.collapsedGroups : new Set();
  const collapsedSubs = opts.collapsedSubs instanceof Set ? opts.collapsedSubs : new Set();
  const handlers = {
    onEdit: typeof opts.onEdit === 'function' ? opts.onEdit : () => {},
    onCancelEdit: typeof opts.onCancelEdit === 'function' ? opts.onCancelEdit : () => {},
    onSaveEdit: typeof opts.onSaveEdit === 'function' ? opts.onSaveEdit : () => {},
    onDelete: typeof opts.onDelete === 'function' ? opts.onDelete : () => {},
    onCancelDelete: typeof opts.onCancelDelete === 'function' ? opts.onCancelDelete : () => {},
  };
  const onToggle = typeof opts.onToggle === 'function' ? opts.onToggle : () => {};
  const onToggleGroup = typeof opts.onToggleGroup === 'function' ? opts.onToggleGroup : () => {};
  const onToggleSub = typeof opts.onToggleSub === 'function' ? opts.onToggleSub : () => {};

  const buildRow = (item) => {
    const entry = item.entry;
    const expanded = expandedIds.has(entry.id);
    const row = document.createElement('div');
    row.className = 'inbox-item' + (expanded ? ' expanded' : '');
    row.setAttribute('data-msg-id', entry.id);
    const timeEl = document.createElement('div');
    timeEl.className = 'inbox-item-time';
    timeEl.textContent = entry.timeText;
    row.appendChild(timeEl);
    if (item.badge) {
      const badge = document.createElement('span');
      badge.className = 'inbox-item-badge';
      badge.textContent = item.badge;
      row.appendChild(badge);
    }
    const titleEl = document.createElement('div');
    titleEl.className = 'inbox-item-title';
    titleEl.textContent = entry.title;
    titleEl.setAttribute('role', 'button');
    titleEl.setAttribute('tabindex', '0');
    titleEl.onclick = () => onToggle(entry.id);
    titleEl.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle(entry.id); }
    };
    row.appendChild(titleEl);
    if (expanded) row.appendChild(buildDetail(entry, editingId, handlers, opts.confirmDeleteId || ''));
    return row;
  };

  const buildFree = (entry) => {
    const free = document.createElement('div');
    free.className = 'inbox-free';
    for (const ln of entry.lines) {
      const p = document.createElement('div');
      p.className = 'inbox-free-line';
      p.textContent = ln;
      free.appendChild(p);
    }
    return free;
  };

  listEl.innerHTML = '';
  const groups = buildInboxGroups(entries, {
    groupFilter: opts.groupFilter,
    subFilter: opts.subFilter,
  });
  const multiGroup = groups.length > 1;
  const frag = document.createDocumentFragment();

  for (const g of groups) {
    const section = document.createElement('section');
    section.className = 'inbox-group';
    section.setAttribute('data-group', g.key);
    // 单组时省略组头（multiGroup=false）→ 不得再沿用收起态，否则内容被藏且没有组头可点开（v0.6.8 修复）
    const gCollapsed = multiGroup && collapsedGroups.has(g.key);
    if (gCollapsed) section.classList.add('collapsed');
    // 只有一个组时省略组头，二级类目头直接吸顶到列表顶端
    section.style.setProperty('--inbox-group-head-h', multiGroup ? '34px' : '0px');
    if (multiGroup) {
      const head = document.createElement('div');
      head.className = 'inbox-group-head';
      head.setAttribute('role', 'button');
      head.setAttribute('tabindex', '0');
      head.setAttribute('data-group-key', g.key);
      head.appendChild(span('inbox-group-name', g.key));
      head.appendChild(span('inbox-group-count', String(g.count)));
      if (g.subs.length > 1) head.appendChild(span('inbox-group-meta', '· ' + g.subs.length + ' 类'));
      head.appendChild(span('inbox-group-toggle', gCollapsed ? '展开 ▸' : '收起 ▾'));
      head.onclick = () => onToggleGroup(g.key);
      keyActivate(head, () => onToggleGroup(g.key));
      section.appendChild(head);
    }

    const body = document.createElement('div');
    body.className = 'inbox-group-body';
    // v0.6.11：羊毛下二级选「全部」时不按二级类目分组，直接平铺全部羊毛条目（已按时间倒序）；
    // 只有筛选到某个具体二级类目时才保留单类目平铺。
    const useSubs = g.key === '羊毛' && g.subs.length > 1
      && opts.subFilter && opts.subFilter !== ALL;
    if (useSubs) {
      for (const sg of g.subs) {
        const subKey = g.key + '/' + sg.key;
        const sCollapsed = collapsedSubs.has(subKey);
        const wrap = document.createElement('div');
        wrap.className = 'inbox-subgroup' + (sg.key === '限量' ? ' warn' : '') + (sCollapsed ? ' collapsed' : '');
        wrap.setAttribute('data-sub', subKey);
        const sHead = document.createElement('div');
        sHead.className = 'inbox-subgroup-head';
        sHead.setAttribute('role', 'button');
        sHead.setAttribute('tabindex', '0');
        sHead.setAttribute('data-sub-key', subKey);
        sHead.appendChild(span('inbox-subgroup-name', sg.key));
        sHead.appendChild(span('inbox-subgroup-count', String(sg.items.length)));
        sHead.appendChild(span('inbox-subgroup-toggle', sCollapsed ? '展开 ▸' : '收起 ▾'));
        sHead.onclick = () => onToggleSub(subKey);
        keyActivate(sHead, () => onToggleSub(subKey));
        const sBody = document.createElement('div');
        sBody.className = 'inbox-subgroup-body';
        for (const it of sg.items) sBody.appendChild(buildRow(it));
        wrap.append(sHead, sBody);
        body.appendChild(wrap);
      }
    } else {
      let items = g.items;
      if (g.key === '羊毛' && opts.subFilter && opts.subFilter !== ALL) {
        items = items.filter((it) => it.sub === opts.subFilter);
      }
      for (const it of items) body.appendChild(buildRow(it));
    }
    for (const fe of g.free || []) body.appendChild(buildFree(fe));
    section.appendChild(body);
    frag.appendChild(section);
  }

  if (!frag.childNodes.length) {
    const empty = document.createElement('div');
    empty.className = 'inbox-empty';
    empty.textContent = '该类型暂无消息';
    frag.appendChild(empty);
  }
  listEl.appendChild(frag);
}

// 渲染一级 / 二级筛选 chips；只有选中「羊毛」且羊毛下存在 ≥2 个二级类目时才显示二级 chips。
export function renderInboxChips(chipsEl, subChipsEl, entries, opts = {}) {
  const sum = summarizeInbox(entries);
  const groupFilter = opts.groupFilter || ALL;
  const subFilter = opts.subFilter || ALL;
  const onFilterGroup = typeof opts.onFilterGroup === 'function' ? opts.onFilterGroup : () => {};
  const onFilterSub = typeof opts.onFilterSub === 'function' ? opts.onFilterSub : () => {};

  const chip = (cls, label, count, active, onClick) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'inbox-chip' + cls + (active ? ' active' : '');
    btn.textContent = label + ' ' + count;
    btn.onclick = onClick;
    return btn;
  };

  if (chipsEl) {
    chipsEl.innerHTML = '';
    chipsEl.appendChild(chip('', '全部', sum.total, groupFilter === ALL, () => onFilterGroup(ALL)));
    for (const g of sum.groups) {
      chipsEl.appendChild(chip('', g.key, g.count, groupFilter === g.key, () => onFilterGroup(g.key)));
    }
  }
  if (subChipsEl) {
    const show = groupFilter === '羊毛' && sum.woolSubs.length > 1;
    subChipsEl.hidden = !show;
    subChipsEl.innerHTML = '';
    if (show) {
      const woolTotal = sum.groups.reduce((n, g) => n + (g.key === '羊毛' ? g.count : 0), 0);
      subChipsEl.appendChild(chip(' sub', '全部', woolTotal, subFilter === ALL, () => onFilterSub(ALL)));
      for (const s of sum.woolSubs) {
        subChipsEl.appendChild(chip(' sub' + (s.key === '限量' ? ' warn' : ''), s.key, s.count,
          subFilter === s.key, () => onFilterSub(s.key)));
      }
    }
  }
}
