// 注册记录：在消息详情里登记「注册地址 + 注册方式」，记录存进一篇隐藏笔记
// 「📝 注册记录」（与消息箱同一套思路）：
//  - 用 HTML 注释 <!-- reg:id --> 作稳定块标记，随笔记保存 / 七牛同步 / GitHub 备份；
//  - 状态键 registerRecords = { noteId } 只记隐藏笔记 id，不占左侧页签；
//  - 本模块只做纯数据解析 / 拼装 / 校验，不直接读写 storage，也不发网络请求。
import { escapeHtml } from './messages.js';

export const REG_NOTE_TITLE = '📝 注册记录';
export const REG_STATE_KEY = 'registerRecords';
export const REGISTRATION_METHODS = ['Google', '邮箱', 'Linux.do', 'GitHub', '手机号'];

const MARKER_TEXT_RE = /^\s*reg:([A-Za-z0-9][A-Za-z0-9_.-]{0,79})\s*$/;
const BLOCK_TAGS_RE = /^(DIV|P|LI|UL|OL|H[1-6]|PRE|BLOCKQUOTE|HR|TR|TABLE)$/;
const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"'（），、。；：！？」』】]+/gi;

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 把一段 HTML 片段转成逐行纯文本（与 inbox-view 的 htmlToLines 同口径，独立实现避免循环依赖）
function htmlToLines(htmlFragment) {
  const root = document.createElement('div');
  root.innerHTML = String(htmlFragment == null ? '' : htmlFragment);
  const lines = [];
  let cur = '';
  const flush = () => { lines.push(cur.replace(/\u00a0/g, ' ').trim()); cur = ''; };
  const walk = (node) => {
    if (node.nodeType === 3) {
      const parts = String(node.nodeValue || '').replace(/\r\n?/g, '\n').split('\n');
      parts.forEach((part, i) => {
        if (i > 0) flush();
        cur += part;
      });
      return;
    }
    if (node.nodeType !== 1) return; // 注释等跳过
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

// ===== 状态键 registerRecords =====
// 结构 { noteId, deletedIds }：deletedIds 是用户明确删除过的记录 id 墓碑（v0.7.4，
// 走查第 6 条）。两台设备并发改同一篇隐藏笔记时同步层按块并集合并，墓碑保证
// 本机删掉的记录不会被另一台尚未同步到删除的设备整篇带回来。

const REG_TOMBSTONE_MAX = 500;

function regIdList(v) {
  return Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === 'string' && x))] : [];
}

export function emptyRegState() {
  return { noteId: '', deletedIds: [] };
}

export async function readRegState() {
  const r = await chrome.storage.local.get(REG_STATE_KEY);
  const s = (r && r[REG_STATE_KEY]) || {};
  return {
    noteId: typeof s.noteId === 'string' ? s.noteId : '',
    deletedIds: regIdList(s.deletedIds),
  };
}

// deletedIds 未显式给出时保留存储里的旧值：调用方常用 writeRegState({ noteId }) 只更新 id，
// 不能顺手把墓碑清掉
export async function writeRegState(s) {
  let prevDeleted = null;
  if (!Array.isArray(s && s.deletedIds)) {
    try { prevDeleted = (await readRegState()).deletedIds; } catch (_) { prevDeleted = []; }
  }
  const next = {
    noteId: s && typeof s.noteId === 'string' ? s.noteId : '',
    deletedIds: Array.isArray(s && s.deletedIds) ? regIdList(s.deletedIds).slice(-REG_TOMBSTONE_MAX) : prevDeleted,
  };
  await chrome.storage.local.set({ [REG_STATE_KEY]: next });
  return next;
}

// 记录一条墓碑：用户删除/取消登记成功落盘后调用
export async function addRegTombstone(id) {
  const v = typeof id === 'string' ? id.trim() : '';
  if (!v) return;
  const st = await readRegState();
  if (st.deletedIds.includes(v)) return;
  await writeRegState({ noteId: st.noteId, deletedIds: [...st.deletedIds, v] });
}

// ===== 记录块 HTML（纯函数）=====

function recordLines(rec) {
  return [
    '注册地址：' + escapeHtml(rec.address || ''),
    '注册方式：' + escapeHtml(rec.method || ''),
    '登记时间：' + escapeHtml(rec.at || ''),
    '来源：' + escapeHtml(rec.msgId || ''),
  ];
}

export function buildRegisterRecordBlockHtml(rec) {
  return '<div><!-- reg:' + rec.id + ' --><br>' + recordLines(rec).join('<br>') + '</div>';
}

// 解析隐藏笔记 HTML 里的所有注册记录，按文档顺序返回 [{ id, msgId, address, method, at }]
export function parseRegisterRecords(html) {
  const root = document.createElement('div');
  root.innerHTML = String(html == null ? '' : html);
  const owner = new Map();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_COMMENT, null);
  for (let c = walker.nextNode(); c; c = walker.nextNode()) {
    const m = MARKER_TEXT_RE.exec((c.nodeValue || '').trim());
    if (!m) continue;
    let top = c;
    while (top.parentNode && top.parentNode !== root) top = top.parentNode;
    if (top.parentNode !== root || owner.has(top)) continue;
    owner.set(top, m[1]);
  }
  const records = [];
  for (const node of Array.from(root.childNodes)) {
    const id = owner.get(node);
    if (!id) continue;
    const frag = document.createElement('div');
    frag.appendChild(node.cloneNode(true));
    const lines = htmlToLines(frag.innerHTML);
    let address = '';
    let method = '';
    let at = '';
    let msgId = '';
    for (const ln of lines) {
      const m = /^(注册地址|注册方式|登记时间|来源)[：:]\s*(.*)$/.exec(ln);
      if (!m) continue;
      if (m[1] === '注册地址') address = m[2].trim();
      else if (m[1] === '注册方式') method = m[2].trim();
      else if (m[1] === '登记时间') at = m[2].trim();
      else if (m[1] === '来源') msgId = m[2].trim();
    }
    if (!address && !method) continue; // 损坏 / 非本模块块跳过
    records.push({ id, msgId, address, method, at });
  }
  return records;
}

// 定位 reg:id 标记所在的最内层 <div>...</div> 原文区间（与消息块定位同思路）
function locateRegBlock(html, id) {
  const s = String(html == null ? '' : html);
  const markerRe = new RegExp('<!--\\s*reg:' + escapeRegExp(id) + '\\s*-->');
  const m = markerRe.exec(s);
  if (!m) return null;
  const markerStart = m.index;
  const markerEnd = markerStart + m[0].length;
  const tagRe = /<\/?div\b[^>]*>/gi;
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

// 有同 id 块则原位替换（保留 id 与位置），否则追加到末尾；其余内容逐字保留。
export function upsertRegisterRecordBlock(html, rec) {
  const s = String(html == null ? '' : html);
  if (!rec || !rec.id) return s;
  const lines = recordLines(rec);
  const r = locateRegBlock(s, rec.id);
  if (r) {
    const rebuilt = r.markerText + '<br>' + lines.join('<br>');
    return s.slice(0, r.markerStart) + rebuilt + s.slice(r.contentEnd);
  }
  return s + buildRegisterRecordBlockHtml(rec);
}

export function removeRegisterRecordBlock(html, id) {
  const s = String(html == null ? '' : html);
  const r = locateRegBlock(s, id);
  return r ? s.slice(0, r.start) + s.slice(r.end) : s;
}

// ===== 表单校验与默认值 =====

export function validateRegDraft(draft) {
  const d = draft || {};
  const method = typeof d.method === 'string' ? d.method.trim() : '';
  const addr = typeof d.address === 'string' ? d.address.trim() : '';
  if (!method || !REGISTRATION_METHODS.includes(method)) return '请选择注册方式';
  if (!/^https?:\/\/[^\s]+$/i.test(addr)) return '请输入 http(s) 开头的注册地址';
  return '';
}

function trimUrlTail(url) {
  let u = String(url || '');
  for (;;) {
    const before = u;
    u = u.replace(/[.,;:!?]+$/, '');
    if (/\)$/.test(u) && !u.includes('(')) u = u.slice(0, -1);
    if (u === before) return u;
  }
}

// 注册地址只取「注册网站」的链接，绝不拿消息原帖地址充数（原帖多为论坛讨论帖，不是注册页）。
// 只认正文里带注册语义的行：优先「注册地址 / 注册链接 / 邀请链接…」等明确标签行，
// 其次任意含「注册」二字的行；原帖/来源/开奖等行跳过，与 entry.url 相同的链接也剔除。
const REG_ADDRESS_LABEL_RE = /^(?:注册地址|注册链接|注册网址|注册页(?:面)?|注册入口|注册官网|注册网站|官网注册|邀请链接|邀请地址|邀请注册|注册)\s*[：:]/;
const SOURCE_LABEL_RE = /^(?:原帖|原贴|来源|出处|活动帖|活动原帖|帖子地址|开奖时间|开奖)\s*[：:]/;

function sameUrl(a, b) {
  const norm = (u) => String(u || '').trim().replace(/\/+$/, '').toLowerCase();
  return !!a && !!b && norm(a) === norm(b);
}

export function defaultRegisterAddress(entry) {
  const e = entry || {};
  const sourceUrl = String(e.url || '').trim();
  const lines = (e.bodyLines || []).map((ln) => String(ln || '').trim()).filter(Boolean);
  const firstRegUrl = (line) => {
    URL_IN_TEXT_RE.lastIndex = 0;
    let m;
    while ((m = URL_IN_TEXT_RE.exec(line)) !== null) {
      const u = trimUrlTail(m[0]);
      if (/^https?:\/\//i.test(u) && !sameUrl(u, sourceUrl)) return u;
    }
    return '';
  };
  const labeled = lines.filter((ln) => REG_ADDRESS_LABEL_RE.test(ln));
  const mentions = lines.filter((ln) => !REG_ADDRESS_LABEL_RE.test(ln) && !SOURCE_LABEL_RE.test(ln) && /注册/.test(ln));
  for (const ln of [...labeled, ...mentions]) {
    const u = firstRegUrl(ln);
    if (u) return u;
  }
  return '';
}

export function newRegisterRecordId() {
  return 'reg_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// 本地时区 YYYY-MM-DD HH:mm:ss（与消息时间展示同口径，按字符串可直接倒序比较）
export function formatRegisterTime(ms) {
  const t = ms === undefined ? Date.now() : Number(ms);
  const d = new Date(t);
  if (!Number.isFinite(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
