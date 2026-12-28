// 消息箱独立展示层：从「📥 消息箱」笔记 HTML 解析出有序条目并渲染折叠列表。
//
// 设计约束：
//  1) 笔记正文仍是 contenteditable 普通笔记，白名单清洗会剥掉 class/data-*/display，
//     因此折叠态绝不能写进笔记 HTML；这里只读解析、独立 DOM 展示，不污染底层笔记。
//  2) HTML 注释 <!-- msg:id --> 是唯一权威块标记，innerHTML 往返与备份 md 均保留。
//  3) 所有文本走 textContent / escapeHtml；只有 http(s) URL 才生成 <a>，防 XSS。
//  4) 块外自由文本按原位置保留，编辑/删除只动对应 msg:id 块，不重排其余内容。
import { escapeHtml } from './messages.js';
import { buildRegForm, buildSavedRegBar } from './register-view.js';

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

// 过期时间解析：新块有机器可读「⏰ 截止：YYYY-MM-DD HH:mm:ss」行（上海时间）；
// 旧块只有拉取时冻结的标题后缀「（已过期）」或正文里的截止/有效期文案，
// 尽量从文案解析日期，解析不了只保留冻结标记，渲染保持原样不误报。
const EXPIRY_LINE_RE = /^(?:⏰\s*)?(?:截止|到期|有效期至|有效期|过期时间)[：:]\s*(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/;
function parseExpiryText(text) {
  const m = EXPIRY_LINE_RE.exec(String(text || '').trim());
  if (!m) return 0;
  // 日历合法性校验：2026-02-31 不能被 Date.parse 自动滚到 3 月显示假截止日
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return 0;
  if ((m[4] && Number(m[4]) > 23) || (m[5] && Number(m[5]) > 59) || (m[6] && Number(m[6]) > 59)) return 0;
  const iso = m[1] + '-' + m[2] + '-' + m[3] + 'T' + (m[4] || '23') + ':' + (m[5] || '59')
    + ':' + (m[6] || '59') + '+08:00'; // 无时刻按上海当天 23:59:59
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}
// 动态过期徽标：按当前时间算，不再靠拉取时冻结文案
export function expiryBadgeText(entry, now = Date.now()) {
  const exp = entry && entry.expiresAt > 0 ? entry.expiresAt : 0;
  if (!exp) return entry && entry.expiredFrozen ? '已过期' : '';
  const diff = exp - now;
  if (diff <= 0) return '已过期';
  const mins = Math.ceil(diff / 60000);
  if (mins < 60) return '还剩 ' + mins + ' 分钟';
  const hours = Math.ceil(diff / 3600000);
  if (hours < 48) return '还剩 ' + hours + ' 小时';
  return '还剩 ' + Math.ceil(diff / 86400000) + ' 天';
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
  // 元数据只认块尾连续段（构建顺序：截止→原帖→更正→标签，尾部逆序逐项至多消费一次）：
  // 正文中间的「截止：/原帖：/标签：」行是正文内容，不能误认成元数据导致往返丢行/改链接。
  // 构建侧另给正文元数据样行加了零宽前缀隔离，尾部伪行也不会被消费。
  const rest = lines.slice(cursor + 1).filter(Boolean);
  let url = '';
  let tags = '';
  let expiresAt = 0;
  let tail = rest.length;
  const takeTail = (re) => {
    if (tail <= 0) return null;
    const m = re.exec(rest[tail - 1]);
    if (m) tail--;
    return m;
  };
  const tm = takeTail(/^标签：(.+)$/);
  if (tm) tags = tm[1].trim();
  const supLine = tail > 0 && /^⚠️\s*更正旧消息[：:]/.test(rest[tail - 1]) ? rest[--tail] : '';
  const um = takeTail(/^原帖：(.+)$/);
  if (um) url = um[1].trim();
  if (tail > 0) {
    const exp = parseExpiryText(rest[tail - 1]);
    if (exp) { expiresAt = exp; tail--; }
  }
  const bodyLines = rest.slice(0, tail);
  if (supLine) bodyLines.push(supLine); // 更正行保留展示，只参与尾部定位不被误判正文元数据
  // 旧块标题冻结后缀「（已过期）」：剥掉展示、记 expiredFrozen，
  // 有机器时间时以动态计算为准，没有则徽标保持「已过期」原样
  const expiredFrozen = /（已过期）\s*$/.test(title);
  return {
    kind: 'message',
    id,
    timeText: timeText || idFallbackDate(id) || '—',
    hasTime: !!timeText,
    title: expiredFrozen ? title.replace(/（已过期）\s*$/, '') : title,
    bodyLines,
    url,
    tags,
    expiresAt,
    expiredFrozen,
  };
}

// 按 <!-- msg:id --> 标记切块；块外自由文本聚合成 kind='free' 条目按原位置保留。
export function parseInboxEntries(html) {
  const root = document.createElement('div');
  root.innerHTML = String(html == null ? '' : html);
  const owner = new Map(); // 顶层节点 -> [msg id...]（两标记同 div 时逐个成条）
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_COMMENT, null);
  for (let c = walker.nextNode(); c; c = walker.nextNode()) {
    const m = MARKER_TEXT_RE.exec((c.nodeValue || '').trim());
    if (!m) continue;
    let top = c;
    while (top.parentNode && top.parentNode !== root) top = top.parentNode;
    if (top.parentNode !== root) continue;
    if (!owner.has(top)) owner.set(top, []);
    owner.get(top).push(m[1]);
  }
  const entries = [];
  let freeLines = [];
  const flushFree = () => {
    if (freeLines.length) entries.push({ kind: 'free', lines: freeLines });
    freeLines = [];
  };
  for (const node of Array.from(root.childNodes)) {
    const ids = owner.get(node);
    if (ids && ids.length === 1) {
      flushFree();
      entries.push(parseMessageBlockNode(node, ids[0]));
    } else if (ids && ids.length > 1) {
      // 用户编辑把两块合并进同一 div：按标记把该 div 的 HTML 切段，每段独立成条，
      // 否则第二条不可见、删一条连带删另一条
      flushFree();
      const frag = document.createElement('div');
      frag.appendChild(node.cloneNode(true));
      const inner = frag.innerHTML;
      const markerRe = /<!--\s*msg:([A-Za-z0-9][A-Za-z0-9_.-]{0,119})\s*-->/g;
      const hits = [...inner.matchAll(markerRe)];
      hits.forEach((hit, i) => {
        const segEnd = i + 1 < hits.length ? hits[i + 1].index : inner.length;
        const seg = document.createElement('div');
        seg.innerHTML = inner.slice(hit.index, segEnd);
        entries.push(parseMessageBlockNode(seg, hit[1]));
      });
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
  // 向前找包裹标记的 <div> 栈
  const opens = [];
  let t;
  while ((t = tagRe.exec(s)) !== null && t.index < markerStart) {
    if (/^<\/div/i.test(t[0])) opens.pop();
    else opens.push(t.index);
  }
  if (!opens.length) {
    // 标记不在任何 div 内（手工编辑/备份恢复异常 HTML）：只删标记本身，
    // 条目随之消失、其余内容保留为自由文本，不再删不掉
    return { start: markerStart, end: markerEnd, contentEnd: markerEnd, markerStart, markerEnd, markerText: m[0] };
  }
  // 向后找包裹该标记的最近闭合 </div>（容忍 </div > / </div\n> 格式变体）
  tagRe.lastIndex = markerEnd;
  let depth = 0;
  let end = -1;
  let closingStart = -1;
  while ((t = tagRe.exec(s)) !== null) {
    if (/^<\/div/i.test(t[0])) {
      depth--;
      if (depth < 0) { end = tagRe.lastIndex; closingStart = t.index; break; }
    } else depth++;
  }
  if (end < 0) {
    // 有包裹 div 但未闭合：区段到下一 msg 标记或文末，至少可删可编辑
    const nextM = /<!--\s*msg:[A-Za-z0-9][A-Za-z0-9_.-]{0,119}\s*-->/.exec(s.slice(markerEnd));
    const segEnd = nextM ? markerEnd + nextM.index : s.length;
    return { start: markerStart, end: segEnd, contentEnd: segEnd, markerStart, markerEnd, markerText: m[0] };
  }
  const divStart = opens[opens.length - 1];
  // 同 div 内还有其他 msg 标记（块被合并）：本块只占标记到下一标记/闭合标签的区段，
  // 删除/编辑只动本段，不连带另一条
  const inner = s.slice(divStart, closingStart);
  const allMarkers = [...inner.matchAll(/<!--\s*msg:[A-Za-z0-9][A-Za-z0-9_.-]{0,119}\s*-->/g)];
  if (allMarkers.length > 1) {
    const rel = markerStart - divStart;
    const next = allMarkers.find((x) => x.index > rel);
    const segEnd = next ? divStart + next.index : closingStart;
    return {
      start: markerStart, end: segEnd, contentEnd: segEnd,
      markerStart, markerEnd, markerText: m[0],
    };
  }
  return {
    start: divStart, end, contentEnd: closingStart,
    markerStart, markerEnd, markerText: m[0],
  };
}

// 整块移除指定消息（含注释标记与时间行），其余内容逐字保留。
export function removeMessageBlock(html, id) {
  // 重复 id 块全部删除：只删第一块时另一块仍展示、且墓碑已记，口径不一致
  let s = String(html == null ? '' : html);
  for (let guard = 0; guard < 100; guard++) {
    const r = locateMarkerBlock(s, id);
    if (!r) break;
    s = s.slice(0, r.start) + s.slice(r.end);
  }
  return s;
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
  // 旧块只有冻结后缀「（已过期）」无机器时间时，编辑文本把后缀带回标题，
  // 否则仅编辑正文保存后过期状态消失
  const title = entry.expiredFrozen && !(entry.expiresAt > 0)
    ? entry.title + '（已过期）' : entry.title;
  const lines = [title, ...(entry.bodyLines || [])];
  if (entry.expiresAt > 0) {
    // 上海时间格式化回截止行，编辑保存后仍可动态算过期
    const p = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(entry.expiresAt));
    const g = (t) => (p.find((x) => x.type === t) || {}).value || '00';
    lines.push('⏰ 截止：' + g('year') + '-' + g('month') + '-' + g('day')
      + ' ' + g('hour') + ':' + g('minute') + ':' + g('second'));
  }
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
    while (/[.,;:!?]$/.test(url)) url = url.slice(0, -1);
    // 右括号按平衡剥离：维基式 A_(b) 保留，句末多余的 ) 才剥
    while (url.endsWith(')') && (url.match(/\)/g) || []).length > (url.match(/\(/g) || []).length) {
      url = url.slice(0, -1);
    }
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

function buildDetail(entry, editingId, handlers, confirmDeleteId, reg = {}) {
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
  const record = reg.record || null;
  // 登记表单展开时只显示表单（与编辑消息互斥），不再显示已登记条/操作行
  if (reg.formId && reg.formId === entry.id) {
    box.appendChild(buildRegForm(reg.draft || { address: '', method: '' }, reg.error || '', {
      onInputAddress: (v) => handlers.onRegAddressInput(v),
      onPickMethod: (m) => handlers.onPickRegMethod(m),
      onSave: () => handlers.onSaveReg(entry.id),
      onCancel: () => handlers.onCancelReg(entry.id),
    }));
    return box;
  }
  if (record) {
    box.appendChild(buildSavedRegBar(record, {
      onEdit: (id) => handlers.onEditReg(id),
      onUnreg: (id) => handlers.onUnreg(id),
    }));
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
    if (!record) {
      bar.appendChild(actionButton('登记注册', 'inbox-reg-btn', () => handlers.onOpenReg(entry.id)));
    }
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
export const GROUP_ORDER = ['羊毛', '好价', '热议', '新模型', '提醒', '服务', '其他'];
export const WOOL_SUBS = ['免费资源', 'Token 额度', '服务器', '限量', '抽奖'];
const ALL = '全部';

// 归一化 token：小写并去掉空白，让「Token 额度」「token额度」「TOKEN」同口径匹配
function normToken(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/\s+/g, '');
}
// ASCII 关键词按整词匹配（避免站点名里的 'hot' 误命中热议），中文关键词按包含匹配
function tokMatch(tok, key) {
  if (/^[a-z0-9-]+$/.test(key)) return tok === key;
  // 中文包含匹配但否定前缀不命中：「不限量/无服务器/不免费」不能反着分类
  let idx = tok.indexOf(key);
  while (idx >= 0) {
    const prev = idx > 0 ? tok[idx - 1] : '';
    if (!prev || !'不无非没未'.includes(prev)) return true;
    idx = tok.indexOf(key, idx + 1);
  }
  return false;
}

// 规则顺序即优先级：具体类型在前，泛化词在后。
// 注册成功 → 抽奖 → 限量 → Token 额度 → 服务器 → 羊毛 → 红包 → 域名 → 好价 → 热议 → 新模型
const KIND_RULES = [
  { keys: ['注册成功', '控制台地址'], group: '服务', badge: '注册成功' },
  { keys: ['截止提醒', '到期提醒', 'reminder'], group: '提醒', badge: '截止提醒' },
  { keys: ['抽奖', 'lottery', 'giveaway'], group: '羊毛', sub: '抽奖' },
  { keys: ['限量'], group: '羊毛', sub: '限量' },
  { keys: ['token', 'tokens', '注册领额度', '注册额度', '领额度', 'credits', 'registration'], group: '羊毛', sub: 'Token 额度' },
  { keys: ['服务器', 'vps', '容器', '沙盒', 'server'], group: '羊毛', sub: '服务器' },
  { keys: ['羊毛', '免费资源', '免费', '限免', '兑换码', 'freebie'], group: '羊毛', sub: '免费资源' },
  { keys: ['红包', '立减', '支付券'], group: '好价', badge: '红包' },
  { keys: ['域名', '证书', 'ssl'], group: '好价', badge: '域名' },
  { keys: ['好价', '神价', '历史低价', '优惠', 'good-price', 'goodprice', 'discount'], group: '好价' },
  { keys: ['热议', 'hot', '话题'], group: '热议' },
  { keys: ['新模型', '新工具', '模型发布', 'release', 'newmodel'], group: '新模型' },
  // deal 兜底放最后：旧格式无中文前缀时 category=deal 是羊毛类（细分已由上面
  // 抽奖/限量/Token/服务器/免费规则按 tags 先行命中），不能误分好价；
  // 但明确中文前缀（【好价】【热议】【新模型】）必须先于 category 兜底，不能被 deal 吞
  { keys: ['deal'], group: '羊毛', sub: '免费资源' },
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
      // 多段前缀「站点 · category」：第一段是站点名，不参与关键词匹配
      // （站点恰叫 SSL/Token/Hot 时会污染分类），只取 category 等其余段
      const segs = inner.split(/[·・•]/);
      for (const seg of segs.slice(1)) out.push(seg);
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
  let seq = 0;
  for (const e of entries || []) {
    if (!e) continue;
    if (e.kind === 'free') { freeList.push(e); continue; }
    if (e.kind !== 'message') continue;
    const c = classifyInboxEntry(e);
    let b = buckets.get(c.group);
    if (!b) { b = []; buckets.set(c.group, b); }
    b.push({ entry: e, sub: c.sub || '', badge: c.badge || '', seq: seq++ });
  }
  const groups = [];
  for (const key of GROUP_ORDER) {
    const items = buckets.get(key) || [];
    const free = key === '其他' ? freeList : [];
    if (!items.length && !free.length) continue;
    if (groupFilter !== ALL && groupFilter !== key) continue;
    // 同时间保持笔记原始顺序（稳定排序靠 seq 兜底，不按组序打乱）
    items.sort((a, b) => cmpTimeDesc(a.entry, b.entry) || (a.seq - b.seq));
    const g = {
      key,
      count: items.length, // 与 summarizeInbox 同口径：自由文本不计入消息条数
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

// 渲染消息列表（v0.6.12）：一级/二级分类只作筛选，列表统一平铺为一列并按推送时间倒序；
// 不再渲染组头/二级类目头。块外自由文本没有推送时间，统一排在列表末尾。
// opts：groupFilter / subFilter / expandedIds / editingId / onToggle / onEdit / onCancelEdit /
//       onSaveEdit / onDelete / onCancelDelete / confirmDeleteId。
export function renderInboxEntries(listEl, entries, opts = {}) {
  if (!listEl) return;
  const expandedIds = opts.expandedIds instanceof Set ? opts.expandedIds : new Set();
  const editingId = opts.editingId || '';
  const handlers = {
    onEdit: typeof opts.onEdit === 'function' ? opts.onEdit : () => {},
    onCancelEdit: typeof opts.onCancelEdit === 'function' ? opts.onCancelEdit : () => {},
    onSaveEdit: typeof opts.onSaveEdit === 'function' ? opts.onSaveEdit : () => {},
    onDelete: typeof opts.onDelete === 'function' ? opts.onDelete : () => {},
    onCancelDelete: typeof opts.onCancelDelete === 'function' ? opts.onCancelDelete : () => {},
    onOpenReg: typeof opts.onOpenReg === 'function' ? opts.onOpenReg : () => {},
    onEditReg: typeof opts.onEditReg === 'function' ? opts.onEditReg : () => {},
    onUnreg: typeof opts.onUnreg === 'function' ? opts.onUnreg : () => {},
    onSaveReg: typeof opts.onSaveReg === 'function' ? opts.onSaveReg : () => {},
    onCancelReg: typeof opts.onCancelReg === 'function' ? opts.onCancelReg : () => {},
    onPickRegMethod: typeof opts.onPickRegMethod === 'function' ? opts.onPickRegMethod : () => {},
    onRegAddressInput: typeof opts.onRegAddressInput === 'function' ? opts.onRegAddressInput : () => {},
  };
  const onToggle = typeof opts.onToggle === 'function' ? opts.onToggle : () => {};

  const regByMsg = new Map();
  for (const r of opts.regRecords || []) if (r && r.msgId) regByMsg.set(r.msgId, r);

  const buildRow = (item) => {
    const entry = item.entry;
    const expanded = expandedIds.has(entry.id);
    const record = regByMsg.get(entry.id) || null;
    const row = document.createElement('div');
    row.className = 'inbox-item' + (expanded ? ' expanded' : '');
    row.setAttribute('data-msg-id', entry.id);
    const timeEl = document.createElement('div');
    timeEl.className = 'inbox-item-time';
    timeEl.textContent = entry.timeText;
    if (record) {
      const mark = document.createElement('span');
      mark.className = 'reg-mark';
      mark.textContent = '✓ 已登记 · ' + record.method;
      timeEl.appendChild(mark);
    }
    row.appendChild(timeEl);
    if (item.badge) {
      const badge = document.createElement('span');
      badge.className = 'inbox-item-badge';
      badge.textContent = item.badge;
      row.appendChild(badge);
    }
    // 动态过期徽标：每次渲染按当前时间算「已过期/还剩X」
    const expText = expiryBadgeText(entry);
    if (expText) {
      const expBadge = document.createElement('span');
      expBadge.className = 'inbox-item-badge' + (expText === '已过期' ? ' expired' : '');
      expBadge.textContent = '⏰ ' + expText;
      row.appendChild(expBadge);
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
    if (expanded) {
      row.appendChild(buildDetail(entry, editingId, handlers, opts.confirmDeleteId || '', {
        record,
        formId: opts.regFormId || '',
        draft: opts.regDraft,
        error: opts.regError || '',
      }));
    }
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
  const frag = document.createDocumentFragment();
  const items = [];
  const freeList = [];
  for (const g of groups) {
    let gi = g.items;
    if (g.key === '羊毛' && opts.subFilter && opts.subFilter !== ALL) {
      gi = gi.filter((it) => it.sub === opts.subFilter);
    }
    for (const it of gi) items.push(it);
    for (const fe of g.free || []) freeList.push(fe);
  }
  // 全部条目（跨组、跨二级类目）统一按推送时间倒序；无时间的自由文本排在末尾
  items.sort((a, b) => cmpTimeDesc(a.entry, b.entry) || ((a.seq || 0) - (b.seq || 0)));
  for (const it of items) frag.appendChild(buildRow(it));
  for (const fe of freeList) frag.appendChild(buildFree(fe));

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
