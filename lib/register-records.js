// 注册记录：在消息详情里登记「注册地址 + 注册方式」，记录存进一篇隐藏笔记
// 「📝 注册记录」（与消息箱同一套思路）：
//  - 用 HTML 注释 <!-- reg:id --> 作稳定块标记，随笔记保存 / 七牛同步 / GitHub 备份；
//  - 状态键 registerRecords = { noteId } 只记隐藏笔记 id，不占左侧页签；
//  - 本模块只做纯数据解析 / 拼装 / 校验，不直接读写 storage，也不发网络请求。
import { escapeHtml, formatMessageTime } from './messages.js';
import { HIDDEN_REG_TITLE } from './hidden-notes.js';
import { createSerialQueue } from './storage.js';

// 注册记录专用笔记标题。单一事实源在 hidden-notes.js，这里只是面向页面层的旧名别名（v0.7.12）
export const REG_NOTE_TITLE = HIDDEN_REG_TITLE;
export const REG_STATE_KEY = 'registerRecords';
export const REGISTRATION_METHODS = ['Google', '邮箱', 'Linux.do', 'GitHub', '手机号'];

// id 长度口径与消息标记一致（最长 120），避免超长 id 记录 parse 不可见却重复登记
const MARKER_TEXT_RE = /^\s*reg:([A-Za-z0-9][A-Za-z0-9_.-]{0,119})\s*$/;
const REG_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;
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
// 状态写串行化：并发 addRegTombstone/writeRegState 读-改-写会互相覆盖丢墓碑，
// 模块内 promise 链排队（storage.js 的 createSerialQueue）；noteId/deletedIds
// 未显式给出时保留存储旧值不覆盖
const enqueueRegState = createSerialQueue();

async function writeRegStateInner(s) {
  const prev = await readRegState().catch(() => emptyRegState());
  const next = {
    noteId: s && typeof s.noteId === 'string' && s.noteId ? s.noteId : prev.noteId,
    deletedIds: Array.isArray(s && s.deletedIds)
      ? regIdList(s.deletedIds).slice(-REG_TOMBSTONE_MAX) : prev.deletedIds,
  };
  await chrome.storage.local.set({ [REG_STATE_KEY]: next });
  return next;
}

export function writeRegState(s) {
  return enqueueRegState(() => writeRegStateInner(s));
}

// 记录一条墓碑：用户删除/取消登记成功落盘后调用（串行内读最新状态，不覆盖 noteId）
export function addRegTombstone(id) {
  const v = typeof id === 'string' ? id.trim() : '';
  if (!v) return Promise.resolve();
  return enqueueRegState(async () => {
    const st = await readRegState();
    if (st.deletedIds.includes(v)) return;
    await writeRegStateInner({ deletedIds: [...st.deletedIds, v] });
  });
}

// ===== 记录块 HTML（纯函数）=====

// method 大小写不敏感归一到枚举原样（google→Google、linux.do→Linux.do）
export function normalizeMethod(v) {
  const t = typeof v === 'string' ? v.trim() : '';
  return REGISTRATION_METHODS.find((m) => m.toLowerCase() === t.toLowerCase()) || t;
}

function recordLines(rec) {
  // 字段换行清洗：含换行时 build→parse 往返只剩第一行
  const clean = (v) => escapeHtml(String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim());
  return [
    '注册地址：' + clean(rec.address),
    '注册方式：' + clean(normalizeMethod(rec.method)),
    '登记时间：' + clean(rec.at),
    '来源：' + clean(rec.msgId),
  ];
}

function safeRegId(id) {
  const v = String(id == null ? '' : id);
  // id 拼进 HTML 注释前必须校验，损坏/导入的 id 不能把注释撑破
  return REG_ID_RE.test(v) ? v : v.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120) || 'reg_unknown';
}

export function buildRegisterRecordBlockHtml(rec) {
  return '<div><!-- reg:' + safeRegId(rec.id) + ' --><br>' + recordLines(rec).join('<br>') + '</div>';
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
    if (top.parentNode !== root) continue;
    if (!owner.has(top)) owner.set(top, []);
    owner.get(top).push(m[1]);
  }
  const records = [];
  const parseSegment = (fragHtml, id) => {
    const lines = htmlToLines(fragHtml);
    const fields = { address: '', method: '', at: '', msgId: '' };
    const keyOf = { '注册地址': 'address', '注册方式': 'method', '登记时间': 'at', '来源': 'msgId' };
    for (const ln of lines) {
      const m = /^(注册地址|注册方式|登记时间|来源)[：:]\s*(.*)$/.exec(ln);
      if (!m) continue;
      const k = keyOf[m[1]];
      if (!fields[k]) fields[k] = m[2].trim(); // 重复字段行保留首个，不被后者覆盖
    }
    if (!fields.address && !fields.method) return; // 损坏 / 非本模块块跳过
    // 重复 id 只展示首个（编辑 upsert 全改后各块一致）；否则两条同 id 同时展开编辑表单
    if (records.some((r) => r.id === id)) return;
    records.push({ id, ...fields, method: normalizeMethod(fields.method) });
  };
  for (const node of Array.from(root.childNodes)) {
    const ids = owner.get(node);
    if (!ids || !ids.length) continue;
    const frag = document.createElement('div');
    frag.appendChild(node.cloneNode(true));
    if (ids.length === 1) {
      parseSegment(frag.innerHTML, ids[0]);
    } else {
      // 两标记同 div：按标记切段逐条解析，第二条不再不可见
      const inner = frag.innerHTML;
      const hits = [...inner.matchAll(/<!--\s*reg:([A-Za-z0-9][A-Za-z0-9_.-]{0,119})\s*-->/g)];
      hits.forEach((hit, i) => {
        parseSegment(inner.slice(hit.index, i + 1 < hits.length ? hits[i + 1].index : inner.length), hit[1]);
      });
    }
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
  let closingStart = -1;
  let t;
  while ((t = tagRe.exec(s)) !== null) {
    if (/^<\/div/i.test(t[0])) {
      depth--;
      if (depth < 0) { end = tagRe.lastIndex; closingStart = t.index; break; }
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
  const divStart = opens[opens.length - 1];
  // 闭合标签带空格（</div >）也正确定位 contentEnd，不丢闭合标签；
  // 同 div 多标记时只占本标记到下一标记/闭合的区段
  const inner = s.slice(divStart, closingStart);
  const allMarkers = [...inner.matchAll(/<!--\s*reg:[A-Za-z0-9][A-Za-z0-9_.-]{0,119}\s*-->/g)];
  if (allMarkers.length > 1) {
    const rel = markerStart - divStart;
    const next = allMarkers.find((x) => x.index > rel);
    const segEnd = next ? divStart + next.index : closingStart;
    return { start: markerStart, end: segEnd, contentEnd: segEnd, markerStart, markerEnd, markerText: m[0] };
  }
  return {
    start: divStart, end, contentEnd: closingStart,
    markerStart, markerEnd, markerText: m[0],
  };
}

// 有同 id 块则原位替换（保留 id 与位置），否则追加到末尾；其余内容逐字保留。
export function upsertRegisterRecordBlock(html, rec) {
  let s = String(html == null ? '' : html);
  if (!rec || !rec.id) return s;
  const lines = recordLines(rec);
  // 重复 id 块全部更新：只改第一块时第二块继续展示旧值，口径不一致
  let found = false;
  for (let guard = 0; guard < 100; guard++) {
    const r = locateRegBlock(s, rec.id);
    if (!r) break;
    // 已更新过的块内容与目标一致则跳过其后继续找（用位置推进防死循环）
    const rebuilt = r.markerText + '<br>' + lines.join('<br>');
    const next = s.slice(0, r.markerStart) + rebuilt + s.slice(r.contentEnd);
    found = true;
    if (next === s) {
      // 本块已是新值：其后还有同 id 块才递归更新（没有则结束，不能误追加新块）
      if (!locateRegBlock(s.slice(r.end), rec.id)) return s;
      return s.slice(0, r.end) + upsertRegisterRecordBlock(s.slice(r.end), rec);
    }
    s = next;
  }
  return found ? s : s + buildRegisterRecordBlockHtml(rec);
}

export function removeRegisterRecordBlock(html, id) {
  let s = String(html == null ? '' : html);
  for (let guard = 0; guard < 100; guard++) { // 重复 id 块全部删除，口径一致
    const r = locateRegBlock(s, id);
    if (!r) break;
    s = s.slice(0, r.start) + s.slice(r.end);
  }
  return s;
}

// ===== 表单校验与默认值 =====

export function validateRegDraft(draft) {
  const d = draft || {};
  const method = normalizeMethod(d.method);
  const addr = typeof d.address === 'string' ? d.address.trim() : '';
  if (!method || !REGISTRATION_METHODS.includes(method)) return '请选择注册方式';
  // 地址收紧：拒无 host、带凭据（user:pass@）、引号/尖括号/空格的伪 URL
  if (/[\s<>"']/.test(addr)) return '请输入 http(s) 开头的注册地址';
  let u;
  try { u = new URL(addr); } catch (_) { return '请输入 http(s) 开头的注册地址'; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || !u.hostname) {
    return '请输入 http(s) 开头的注册地址';
  }
  // host 校验：拒 a..b 等畸形（空 label/首尾连字符），放行 IPv6 与内网单标签主机名
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host.includes(':')) { // 非 IPv6
    const labels = host.split('.');
    if (labels.some((lb) => !/^[a-z0-9\u0080-\uffff](?:[a-z0-9\u0080-\uffff-]*[a-z0-9\u0080-\uffff])?$/i.test(lb))) {
      return '请输入 http(s) 开头的注册地址';
    }
  }
  return '';
}

function trimUrlTail(url) {
  let u = String(url || '');
  for (;;) {
    const before = u;
    u = u.replace(/[.,;:!?]+$/, '');
    // 括号平衡剥离：Markdown [x](url_(a)) 只剥最外层多余的 )
    if (/\)$/.test(u) && (u.match(/\)/g) || []).length > (u.match(/\(/g) || []).length) u = u.slice(0, -1);
    if (u === before) return u;
  }
}

// 注册地址优先取「注册网站」的链接：只认正文里带注册语义的行（明确标签行优先，
// 其次任意含「注册」二字的行；原帖/来源/开奖等行跳过，与 entry.url 相同的链接也剔除）。
// v0.7.17 按用户要求（2026-12-30 截图抽奖消息）：没有注册链接时改为回退预填该消息
// 的原帖链接，省去手动复制；回退值须通过 validateRegDraft 的 http(s) 白名单校验。
// 历史背景：v0.7.2 曾刻意禁止回填原帖（论坛讨论帖未必是注册页），用户实际流程
// 常以原帖作入口/线索，故改为「有注册链接用注册链接，没有就用原帖」，仍可在表单改写。
const REG_ADDRESS_LABEL_RE = /^(?:注册地址|注册链接|注册网址|注册页(?:面)?|注册入口|注册官网|注册网站|官网注册|邀请链接|邀请地址|邀请注册|注册)\s*[：:]/;
const SOURCE_LABEL_RE = /^(?:原帖|原贴|来源|出处|活动帖|活动原帖|帖子地址|开奖时间|开奖)\s*[：:]/;

function sameUrl(a, b) {
  // 原帖变体归一：http/https、www. 前缀、尾斜杠、大小写都算同一地址
  const norm = (u) => String(u || '').trim().toLowerCase()
    .replace(/^https?:\/\//, '').replace(/^www\./, '')
    .replace(/[?#].*$/, '').replace(/\/+$/, ''); // query/fragment 变体也算原帖同一地址
  return !!a && !!b && norm(a) === norm(b);
}

export function defaultRegisterAddress(entry) {
  const e = entry || {};
  const sourceUrl = String(e.url || '').trim();
  const lines = (Array.isArray(e.bodyLines) ? e.bodyLines : []).map((ln) => String(ln || '').trim()).filter(Boolean);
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
  // 无注册链接 → 回退原帖链接；非法/非 http(s) 原帖仍留空，与保存校验同口径
  const fallback = sourceUrl.trim();
  return validateRegDraft({ address: fallback, method: '邮箱' }) === '' ? fallback : '';
}

export function newRegisterRecordId() {
  return 'reg_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// 上海时区 YYYY-MM-DD HH:mm:ss（与消息时间同口径；本机时区不同时登记时间不漂移，
  // 按字符串可直接倒序比较）
export function formatRegisterTime(ms) {
  if (ms === null || ms === '') return ''; // null 不能显示成 1970-01-01
  const t = ms === undefined ? Date.now() : Number(ms);
  return formatMessageTime(t);
}
