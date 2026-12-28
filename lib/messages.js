// 消息箱：只读拉取私有仓库（默认 airitian/muse-messages）的消息，累加进一篇专用笔记
// 「📥 消息箱」。用户在笔记里标记 / 删除 / 编辑；最终内容随既有七牛同步 + GitHub
// 全量备份外发（零新增发布通道）。
//
// 约束：
//  1) 只发 GET，永不写源头仓库；令牌复用 githubBackup.token。
//  2) 配置独立键 githubMessages = { owner, repo, branch }，绝不存令牌、绝不并入 settings。
//  3) 状态独立键 messageInbox = { noteId, pulledIds, deletedIds, inNoteIds, lastPullAt, lastPullError }，
//     与笔记内容分离；id 按日期前缀保留 30 天（解析失败保守保留）。
//     inNoteIds：已确认出现在笔记 HTML 里的 id 快照（v0.7.3），供墓碑扫描区分
//     「用户整块删掉的消息」与「从未写进笔记的幽灵 id」；旧版状态没有该字段（null）。
//  4) 追加在页面侧串行执行（main.js 的 persist() 是整表写），本模块只取数据 + 纯函数拼 HTML。
//  5) 标记行只能用 HTML 注释 <!-- msg:id -->：sanitizeContent 会剥掉白名单外属性，
//     注释不是元素，innerHTML 往返保留。
import { getGithubBackupConfig } from './github-backup.js';
import { fetchWithTimeout } from './qiniu.js';

const API_ROOT = 'https://api.github.com';
const CONFIG_KEY = 'githubMessages';
const STATE_KEY = 'messageInbox';
const LEGACY_KEYS = ['githubMessagesCache', 'githubMessagesSeenAt', 'githubMessagesStatus'];
const DIR = 'messages/';
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;
const MARKER_SRC = '<!--\\s*msg:([A-Za-z0-9][A-Za-z0-9_.-]{0,119})\\s*-->';
// 推送端 FORMAT.md v1.1 的 ts / created_at：定长含秒、固定 +08:00 偏移。
// 命中时直接展示其字面时间（推送时间），不做本机时区换算。
const PUSH_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+08:00$/;
const TIMEOUT = 30000;
const RETRY_DELAYS = [0, 800, 2000];
const ID_RETENTION_DAYS = 30;
const dec = new TextDecoder('utf-8');

export const MAX_AUTHOR = 40;
export const INBOX_NOTE_TITLE = '📥 消息箱';

const msgOf = (e) => String((e && e.message) || e || '未知错误');
const pad2 = (n) => String(n).padStart(2, '0');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function apiError(message, kind, status = 0, retryable = false) {
  const e = new Error(message);
  e.kind = kind;
  e.status = status;
  e.retryable = retryable;
  return e;
}

export function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function str(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return '';
}

function strArray(v) {
  return Array.isArray(v)
    ? [...new Set(v.filter((x) => typeof x === 'string' && x))]
    : [];
}

// ===== 日期（本机时区，与源头 ts 口径一致）=====

export function localDateKey(d = new Date()) {
  const dt = d instanceof Date ? d : new Date(d);
  return dt.getFullYear() + '-' + pad2(dt.getMonth() + 1) + '-' + pad2(dt.getDate());
}

function parseDateKey(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
  if (!m) return null;
  const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return dt.getFullYear() === Number(m[1]) && dt.getMonth() === Number(m[2]) - 1
    && dt.getDate() === Number(m[3]) ? dt : null;
}

function shiftDateKey(key, deltaDays) {
  const dt = parseDateKey(key);
  if (!dt) return key;
  dt.setDate(dt.getDate() + deltaDays);
  return localDateKey(dt);
}

function isoWeekKeyOfDateKey(dateKey) {
  const d = parseDateKey(dateKey);
  if (!d) return '';
  const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7) + 3);
  const isoYear = date.getUTCFullYear();
  const th = new Date(Date.UTC(isoYear, 0, 4));
  th.setUTCDate(th.getUTCDate() - ((th.getUTCDay() + 6) % 7) + 3);
  return isoYear + '-W' + pad2(1 + Math.round((date - th) / 604800000));
}

function idDateMillis(id) {
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(String(id || ''));
  if (!m) return null;
  const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  return Number.isFinite(t) ? t : null;
}

function pruneIdList(ids) {
  const today = parseDateKey(localDateKey());
  const cutoff = (today ? today.getTime() : Date.now()) - (ID_RETENTION_DAYS - 1) * 86400000;
  return strArray(ids).filter((id) => {
    const t = idDateMillis(id);
    return t === null || t >= cutoff;
  });
}

// ===== 配置与状态 =====

export async function getMessagesConfig() {
  const r = await chrome.storage.local.get(CONFIG_KEY);
  const c = (r && r[CONFIG_KEY]) || {};
  return {
    owner: typeof c.owner === 'string' ? c.owner.trim() : '',
    repo: typeof c.repo === 'string' ? c.repo.trim() : '',
    branch: typeof c.branch === 'string' && c.branch.trim() ? c.branch.trim() : 'main',
  };
}

export async function saveMessagesConfig(patch = {}) {
  const old = await getMessagesConfig();
  const next = {
    owner: typeof patch.owner === 'string' ? patch.owner.trim() : old.owner,
    repo: typeof patch.repo === 'string' ? patch.repo.trim() : old.repo,
    branch: typeof patch.branch === 'string' && patch.branch.trim() ? patch.branch.trim() : old.branch,
  };
  await chrome.storage.local.set({ [CONFIG_KEY]: next });
  return next;
}

function isBadRepoName(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  return !s || /^\.+$/.test(s); // `.` / `..` 会被 URL 规范化吃掉一层路径
}

export function emptyInboxState() {
  return { noteId: '', pulledIds: [], deletedIds: [], inNoteIds: [], lastPullAt: 0, lastPullError: '' };
}

export async function readInboxState() {
  const r = await chrome.storage.local.get(STATE_KEY);
  const s = (r && r[STATE_KEY]) || {};
  return {
    noteId: typeof s.noteId === 'string' ? s.noteId : '',
    pulledIds: strArray(s.pulledIds),
    deletedIds: strArray(s.deletedIds),
    // 旧版状态没有 inNoteIds 字段 → null（调用方据此沿用 pulledIds 基线的兼容行为）；
    // 新版状态（哪怕空数组）返回数组
    inNoteIds: Array.isArray(s.inNoteIds) ? strArray(s.inNoteIds) : null,
    lastPullAt: Number.isFinite(s.lastPullAt) ? s.lastPullAt : 0,
    lastPullError: typeof s.lastPullError === 'string' ? s.lastPullError : '',
  };
}

export async function writeInboxState(s) {
  const next = {
    noteId: typeof s.noteId === 'string' ? s.noteId : '',
    pulledIds: strArray(s.pulledIds),
    deletedIds: strArray(s.deletedIds),
    lastPullAt: Number.isFinite(s.lastPullAt) ? s.lastPullAt : 0,
    lastPullError: typeof s.lastPullError === 'string' ? s.lastPullError : '',
  };
  // inNoteIds 仅在调用方明确给出数组时落盘（空数组也算）：旧版状态是 null/缺省，
  // 不能凭空补 []，否则历史 pulledIds 会被墓碑扫描当成“从未进过笔记的幽灵 id”全部放回重拉
  if (Array.isArray(s.inNoteIds)) next.inNoteIds = pruneIdList(s.inNoteIds);
  await chrome.storage.local.set({ [STATE_KEY]: next });
  return next;
}

export async function cleanupLegacyKeys() {
  try { await chrome.storage.local.remove(LEGACY_KEYS); } catch (_) { /* 忽略 */ }
}

// ===== GitHub 只读封装（只有 GET）=====

function humanError(e) {
  const k = e && e.kind;
  if (k === 'auth') return '令牌失效或未授权该仓库（401/403）：请确认 PAT 已勾选该消息仓库的 Contents 读权限';
  if (k === 'ratelimit') return 'GitHub 接口限流（已重试 2 次仍失败），请稍后再试';
  if (k === 'server') return 'GitHub 服务异常（5xx），请稍后重试';
  if (k === 'format') return msgOf(e);
  return '拉取消息失败：' + msgOf(e);
}

async function ghGetOnce(path, token, raw) {
  let res;
  try {
    res = await fetchWithTimeout(API_ROOT + path, {
      method: 'GET',
      headers: {
        Accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json',
        Authorization: 'Bearer ' + token,
        'X-GitHub-Api-Version': '2022-11-28',
      },
    }, TIMEOUT);
  } catch (e) {
    throw apiError('网络失败：' + msgOf(e), 'network', 0, true);
  }
  if (res.status === 404) return { notFound: true };
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const rem = res.headers && res.headers.get ? res.headers.get('x-ratelimit-remaining') : null;
    if (res.status === 429 || (res.status === 403 && (rem === '0' || /rate limit/i.test(text)))) {
      throw apiError('GitHub 接口限流（' + res.status + '）', 'ratelimit', res.status, true);
    }
    if (res.status === 401 || res.status === 403) {
      throw apiError('令牌失效或未授权该仓库（' + res.status + '）', 'auth', res.status);
    }
    if (res.status >= 500) throw apiError('GitHub 服务异常（' + res.status + '）', 'server', res.status, true);
    throw apiError('GitHub API ' + res.status + ' ' + text.slice(0, 200), 'api', res.status);
  }
  if (raw) return { text: await res.text() };
  const data = await res.json().catch(() => null);
  if (data === null) throw apiError('GitHub 响应不是合法 JSON', 'api', res.status);
  return { data };
}

async function ghGet(path, token, raw) {
  let last;
  for (let i = 0; i < RETRY_DELAYS.length; i++) {
    if (RETRY_DELAYS[i]) await sleep(RETRY_DELAYS[i]);
    try { return await ghGetOnce(path, token, raw); }
    catch (e) {
      last = e;
      if (!e.retryable || i === RETRY_DELAYS.length - 1) throw e;
    }
  }
  throw last;
}

export async function validateMessagesRepo(token, owner, repo) {
  if (isBadRepoName(owner) || isBadRepoName(repo)) {
    throw apiError('仓库所有者 / 仓库名非法（不能为空，也不能是 . 或 .. 这类纯点号），请到设置页修正', 'invalid-name');
  }
  const { data } = await ghGet('/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo), token, false);
  if (!data || !data.full_name) throw apiError('仓库不存在或令牌无权访问（404）', 'notfound', 404);
  if (data.private !== true) throw apiError('该仓库不是私有仓库，已拒绝保存', 'private');
  return { private: true, fullName: data.full_name, defaultBranch: data.default_branch || 'main' };
}

async function fetchRepoFileText(auth, path) {
  const apiPath = '/repos/' + encodeURIComponent(auth.owner) + '/' + encodeURIComponent(auth.repo)
    + '/contents/' + path.split('/').map((s) => encodeURIComponent(s)).join('/')
    + '?ref=' + encodeURIComponent(auth.branch);
  const first = await ghGet(apiPath, auth.token, false);
  if (first.notFound) return null;
  const d = first.data;
  if (d && typeof d.content === 'string' && d.content && (!d.encoding || d.encoding === 'base64')) {
    const bin = atob(d.content.replace(/\s+/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return dec.decode(bytes);
  }
  const raw = await ghGet(apiPath, auth.token, true); // 大文件（>1MB）不内联内容
  return raw.notFound ? null : (typeof raw.text === 'string' ? raw.text : null);
}

function parseMessageArray(text, path) {
  let data;
  try { data = JSON.parse(text); }
  catch (_) { throw apiError('消息文件不是合法 JSON，已整批拒绝：' + path, 'format'); }
  if (!Array.isArray(data)) throw apiError('消息文件不是消息数组，已整批拒绝：' + path, 'format');
  return data;
}

// 推送时间：优先 ts，回退 created_at（周视图会补 created_at = ts）。
// tsMillis 用于排序与按日筛选；tsText 是严格 FORMAT.md 格式下的「原样推送时间」，
// 带秒且不随本机时区改写（YYYY-MM-DD HH:mm:ss）。两者都解析失败时均为 0 / 空串。
function parsePushTime(raw) {
  for (const value of [str(raw.ts), str(raw.created_at)]) {
    if (!value) continue;
    const t = Date.parse(value);
    if (!Number.isFinite(t)) continue;
    const m = PUSH_TIME_RE.exec(value);
    if (m) {
      const year = Number(m[1]);
      const month = Number(m[2]);
      const day = Number(m[3]);
      const hour = Number(m[4]);
      const minute = Number(m[5]);
      const second = Number(m[6]);
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31
        && hour <= 23 && minute <= 59 && second <= 59) {
        const dt = new Date(year, month - 1, day);
        if (dt.getFullYear() === year && dt.getMonth() === month - 1 && dt.getDate() === day) {
          return { tsMillis: t, tsText: m[1] + '-' + m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5] + ':' + m[6] };
        }
      }
      return { tsMillis: t, tsText: '' };
    }
    return { tsMillis: t, tsText: '' };
  }
  return { tsMillis: 0, tsText: '' };
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = str(raw.id);
  if (!id || !ID_RE.test(id)) return null;
  const title = str(raw.title).trim() || id;
  const urlRaw = str(raw.url).trim();
  const push = parsePushTime(raw);
  const exp = Date.parse(str(raw.expires_at));
  const parts = [str(raw.site).trim(), str(raw.category).trim()];
  if (str(raw.priority).trim().toLowerCase() === 'high') parts.push('🔥');
  return {
    id,
    headText: '【' + (parts.filter(Boolean).join(' · ') || '消息') + '】' + title
      + (Number.isFinite(exp) && exp < Date.now() ? '（已过期）' : ''),
    body: str(raw.body),
    url: /^https?:\/\//i.test(urlRaw) ? urlRaw : '',
    tags: Array.isArray(raw.tags) ? raw.tags.map(str).filter(Boolean).slice(0, 20) : [],
    tsMillis: push.tsMillis,
    tsText: push.tsText,
  };
}

// 只读拉取：今天 + 昨天，并合并对应周文件的同日条目（day 可能不完整，id 去重兜底）。
// 失败时 ok=false，不产生任何追加；成功时返回待追加的 items，写盘由页面侧完成。
export async function pullInboxMessages() {
  let backup, cfg, state;
  try {
    [backup, cfg, state] = await Promise.all([getGithubBackupConfig(), getMessagesConfig(), readInboxState()]);
  } catch (e) {
    // 读取配置失败时仍尽量取回当前消息箱状态：调用方只该更新 lastPullError，
    // 绝不能因为失败返回里缺 state 就把 noteId/pulledIds/deletedIds 覆盖成空
    let cur = null;
    try { cur = await readInboxState(); } catch (_) { /* 状态同样不可读：返回里不带 state，页面侧也不写状态 */ }
    return {
      ok: false, configured: false, kind: 'storage', reason: '读取本地配置失败：' + msgOf(e),
      ...(cur ? { state: cur } : {}),
    };
  }
  const owner = cfg.owner || backup.owner || '';
  // 状态统一归一化（剪枝 30 天外 id）；之后任何失败分支都原样带回 state，页面只改错误信息
  state = {
    ...state,
    pulledIds: pruneIdList(state.pulledIds),
    deletedIds: pruneIdList(state.deletedIds),
    inNoteIds: Array.isArray(state.inNoteIds) ? pruneIdList(state.inNoteIds) : null,
  };
  if (!backup.token || !owner || !cfg.repo) {
    return {
      ok: false, configured: false, kind: 'not-configured', state,
      reason: '未配置消息仓库：请到设置页「GitHub 消息仓库」填写并保存',
    };
  }
  if (isBadRepoName(owner) || isBadRepoName(cfg.repo)) {
    return {
      ok: false, configured: true, kind: 'invalid-name', state,
      reason: '仓库所有者 / 仓库名非法（不能为空，也不能是 . 或 .. 这类纯点号），请到设置页修正',
    };
  }
  const auth = { token: backup.token, owner, repo: cfg.repo, branch: cfg.branch || 'main' };
  const today = localDateKey();
  const dates = [shiftDateKey(today, -1), today];
  const weeks = [...new Set(dates.map(isoWeekKeyOfDateKey))];

  const groups = [];
  try {
    for (const dateKey of dates) {
      const path = DIR + dateKey + '.json';
      const text = await fetchRepoFileText(auth, path);
      if (text != null) groups.push({ raws: parseMessageArray(text, path), filterDate: false });
    }
    for (const weekKey of weeks) {
      const path = DIR + weekKey + '.json';
      const text = await fetchRepoFileText(auth, path);
      if (text != null) groups.push({ raws: parseMessageArray(text, path), filterDate: true });
    }
  } catch (e) {
    return { ok: false, configured: true, kind: (e && e.kind) || 'api', reason: humanError(e), state };
  }

  const wanted = new Set(dates);
  const known = new Set([...state.pulledIds, ...state.deletedIds]);
  const seen = new Set();
  const items = [];
  let skippedInvalid = 0;
  for (const g of groups) {
    for (const raw of g.raws) {
      const item = normalizeItem(raw);
      if (!item) { skippedInvalid++; continue; }
      if (g.filterDate) {
        const key = item.tsMillis > 0 ? localDateKey(new Date(item.tsMillis)) : '';
        if (!wanted.has(key)) continue;
      }
      if (known.has(item.id) || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
  }
  items.sort((a, b) => a.tsMillis - b.tsMillis || a.id.localeCompare(b.id));
  return {
    ok: true, configured: true, state, items, skippedInvalid,
    warnings: skippedInvalid ? ['跳过 ' + skippedInvalid + ' 条无效条目'] : [],
  };
}

// ===== 笔记 HTML 纯函数（块拼装 / 墓碑）=====

// 本地时区（与 localDateKey 同口径）的 YYYY-MM-DD HH:mm:ss；无效/0 返回空串。
// 写成独立行，严格匹配 ^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$，便于折叠列表解析且不与「【」标题冲突。
export function formatMessageTime(tsMillis) {
  const t = Number(tsMillis);
  if (!Number.isFinite(t) || t <= 0) return '';
  const d = new Date(t);
  if (!Number.isFinite(d.getTime())) return '';
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
    + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

export function buildMessageBlockHtml(item) {
  const lines = [];
  // 优先使用推送端 ts/created_at 的原样时间（含秒），无规范格式时回退本地格式化。
  const timeText = (item && item.tsText) || formatMessageTime(item && item.tsMillis);
  if (timeText) lines.push(timeText);
  lines.push(escapeHtml(item.headText));
  for (const ln of String(item.body || '').replace(/\r\n?/g, '\n').split('\n')) {
    if (ln.trim()) lines.push(escapeHtml(ln));
  }
  if (item.url && /^https?:\/\//i.test(item.url)) lines.push('原帖：' + escapeHtml(item.url));
  if (item.tags && item.tags.length) lines.push('标签：' + escapeHtml(item.tags.join('、')));
  return '<div><!-- msg:' + item.id + ' --><br>' + lines.join('<br>') + '</div>';
}

export function extractMarkerIds(html) {
  const out = [];
  const re = new RegExp(MARKER_SRC, 'g');
  const s = String(html == null ? '' : html);
  let m;
  while ((m = re.exec(s)) !== null) out.push(m[1]);
  return out;
}

// 去重第二道：笔记 HTML 里已有的 <!-- msg:id --> 标记同样算“已入库”。
// 只信 state.pulledIds 时，状态写失败 / 恢复备份 / 多窗口旧正文覆盖后会把同一条消息再追加一遍。
export function filterNewItems(items, html) {
  const present = new Set(extractMarkerIds(html));
  return (Array.isArray(items) ? items : []).filter((it) => it && it.id && !present.has(it.id));
}

// 维护“已确认在笔记 HTML 中出现过的 id”快照；旧版状态没有该字段（null）时以 pulledIds 为基线。
export function mergeInNoteIds(state, html) {
  const prev = Array.isArray(state && state.inNoteIds)
    ? strArray(state.inNoteIds)
    : strArray(state && state.pulledIds);
  return strArray([...prev, ...extractMarkerIds(html)]);
}

// 墓碑扫描：笔记里一个标记行都没有时跳过（例如从备份恢复的纯文本），
// 绝不把全部消息记为已删；用户整块删掉消息条 → 从 pulledIds 移入 deletedIds，永不复活。
// v0.7.3：只把“曾经确认出现在笔记 HTML 里（inNoteIds 快照）、现在消失”的 id 入墓碑。
// pulledIds 里从未在 HTML 出现过的幽灵 id（状态过期/被旧正文覆盖/跨窗口竞争）不是用户删除：
// 仅移出 pulledIds（dropped，不入 deletedIds），下次拉取会重新补回，避免误标已删而永不复活。
// 旧版状态没有 inNoteIds（null/缺省）→ 以 pulledIds 为历史基线，保持一次性兼容行为。
export function scanTombstones(html, state) {
  const next = { ...state, pulledIds: [...strArray(state.pulledIds)], deletedIds: [...strArray(state.deletedIds)] };
  const markers = extractMarkerIds(html);
  if (!markers.length) return { state: next, moved: [], dropped: [], gate: 'no-markers' };
  const present = new Set(markers);
  const legacy = !Array.isArray(state.inNoteIds);
  const seenBefore = new Set(legacy ? next.pulledIds : strArray(state.inNoteIds));
  const moved = [];
  const dropped = [];
  next.pulledIds = next.pulledIds.filter((id) => {
    if (present.has(id)) return true;
    if (seenBefore.has(id)) { moved.push(id); return false; }
    dropped.push(id);
    return false;
  });
  for (const id of moved) if (!next.deletedIds.includes(id)) next.deletedIds.push(id);
  next.inNoteIds = strArray([...seenBefore, ...markers]).filter((id) => !next.deletedIds.includes(id));
  return { state: next, moved, dropped, gate: 'ok' };
}

// ===== 页面侧光标偏移保存/恢复（只追加到末尾，原偏移不变）=====

export function captureSelectionOffsets(root) {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount || !root) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const offsetOf = (container, offset) => {
    const r = document.createRange();
    r.setStart(root, 0);
    r.setEnd(container, offset);
    return r.toString().length;
  };
  const a = offsetOf(range.startContainer, range.startOffset);
  const b = offsetOf(range.endContainer, range.endOffset);
  return { start: Math.min(a, b), end: Math.max(a, b) };
}

export function restoreSelectionOffsets(root, offsets) {
  if (!root || !offsets) return;
  const sel = window.getSelection();
  if (!sel) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  const nodes = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
  const range = document.createRange();
  let acc = 0, started = false, ended = false;
  for (const node of nodes) {
    const len = node.length;
    if (!started && offsets.start <= acc + len) {
      range.setStart(node, Math.max(0, offsets.start - acc));
      started = true;
    }
    if (started && !ended && offsets.end <= acc + len) {
      range.setEnd(node, Math.max(0, offsets.end - acc));
      ended = true;
      break;
    }
    acc += len;
  }
  const last = nodes.length ? nodes[nodes.length - 1] : null;
  if (!started) range.setStart(last || root, last ? last.length : 0);
  if (!ended) range.setEnd(last || root, last ? last.length : 0);
  sel.removeAllRanges();
  sel.addRange(range);
}
