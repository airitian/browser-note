// 消息箱（v0.6.0）：只读拉取私有仓库（默认 airitian/muse-messages）的消息，
// 累加进一篇专用笔记「📥 消息箱」。用户在笔记里标记 / 删除 / 编辑；最终内容
// 随项目原有逻辑推送到七牛云与 GitHub 全量备份（零新增发布通道）。
//
// 设计约束（改动前务必读完）：
//  1) **扩展永不写源头仓库**：本模块只发 GET 请求，没有任何写请求路径。
//     源头仓库由 Muse 推送端维护，扩展侧只读。
//  2) 令牌复用 GitHub 全量备份的 fine-grained PAT（githubBackup.token）；
//     仓库配置走独立键 githubMessages = { owner, repo, branch }，**绝不存令牌**、
//     **绝不并入 settings**（设置页 saveSettings 是固定五字段整体覆盖）。
//  3) 状态走独立键 messageInbox = { noteId, pulledIds, deletedIds, lastPullAt,
//     lastPullError, supersededMap }（更正关系 oldId→newId 持久化在同一键里，
//     读侧 readInboxState() 仍返回五字段形状，关系用 readSupersededMap() 读）；
//     另用 messageInboxTitles 存每条消息的「块首文本指纹」，
//     供墓碑扫描的第二道闸判断「标记行没了但内容还在」。状态与笔记内容分离：
//     用户怎么编辑笔记都不影响去重判断。
//  4) 追加**必须**在页面侧串行执行：main.js 的 persist() 是整表写、页面
//     notesCache 是权威副本，service worker 追加会被整表覆盖抹掉（且 id 已记录
//     → 永久丢失）。本模块只负责「取数据 + 纯函数拼 HTML」，写盘由页面做。
//  5) 标记行只能用 HTML 注释 `<!-- msg:id -->`：editor.js 的 sanitizeContent()
//     遍历元素并剥掉白名单外属性，data-* 属性方案不可行；注释不是元素，
//     innerHTML 往返保留。id 必须严格校验（防注释注入 / XSS）。
//     实测（QA 第 1 轮）：github-backup.js 的 htmlToMarkdown 同样**保留**标记行
//     （去壳正则要求 `<` 后紧跟字母或 `/`，注释是 `<!` 不匹配），因此从备份 md
//     恢复回来的笔记仍带去重键；两道闸依然必须保留——用户可能手工删掉标记行。
//  6) 墓碑两道闸：① 笔记里一个标记行都没有 → 标记体系失效，跳过扫描；
//     ② 单条只认「整块消失」——标记行缺失但块首文本仍在 → 不入墓碑。
//  7) 配额：storage.local 只有 10MB（已发生过超限）。pulledIds / deletedIds
//     与 supersededMap 只保留最近 30 天（id 自带 YYYYMMDD 前缀，解析失败保守保留）。
//  8) 同步一致性：七牛「本地权威覆盖」语义下，另一台设备拉取消息会各自累加，
//     靠 id 去重 / 墓碑在各自本地防重复；两台设备的笔记内容以最后同步者为准
//     （既有语义，不为消息箱新增合并逻辑）。
import { getGithubBackupConfig } from './github-backup.js';
import { fetchWithTimeout } from './qiniu.js';

const API_ROOT = 'https://api.github.com';
const CONFIG_KEY = 'githubMessages';
const STATE_KEY = 'messageInbox';
const TITLES_KEY = 'messageInboxTitles';
const LOCK_KEY = 'messageInboxPullLock';
// 旧消息面板（v0.5.x）遗留键：功能下线后必须清掉，避免白占 10MB 配额
const LEGACY_KEYS = ['githubMessagesCache', 'githubMessagesSeenAt', 'githubMessagesStatus'];

const DIR = 'messages/';
const REQUEST_TIMEOUT_MS = 30000;
// 重试 2 次（退避）：网络超时 / 5xx / 限流
const RETRY_DELAYS = [0, 800, 2000];
const ID_RETENTION_DAYS = 30;
const MAX_BACKFILL_DAYS = 7;
const MAX_MANUAL_DATES = 31;
const MAX_ID_LEN = 120;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;
const MARKER_SRC = '<!--\\s*msg:([A-Za-z0-9][A-Za-z0-9_.-]{0,119})\\s*-->';
const SUPERSEDED_MARK = '⚠️已被更正';
const KEEP_MARK = '★';
const DROP_MARK = '✕';
// 更正关系表（oldId → newId）条数上限：与 id 列表一样受 30 天清理约束，这里再兜一层
const MAX_SUPERSEDED_MAP = 500;
// 仓库所有者 / 仓库名：`.`、`..` 及纯点号组合会被 URL 规范化吃掉一层路径
// （encodeURIComponent 不编码点号），请求落到错误端点 → 404 → 静默 0 条。
// 模块侧显式拒绝且不发请求；设置页正则同步排除。
const PURE_DOTS_RE = /^\.+$/;

export const MAX_AUTHOR = 40;
export const INBOX_NOTE_TITLE = '📥 消息箱';
export const PULL_LOCK_TTL_MS = 90000;

const dec = new TextDecoder('utf-8');

// ===== 小工具 =====

function msgOf(e) {
  return String((e && e.message) || e || '未知错误');
}

function apiError(message, kind, status = 0, retryable = false) {
  const e = new Error(message);
  e.kind = kind || '';
  e.status = status;
  e.retryable = !!retryable;
  return e;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function str(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return '';
}

export function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 仓库名非法判定：空串、`.`、`..` 及任意纯点号组合
function isBadRepoName(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  return !s || PURE_DOTS_RE.test(s);
}

const BAD_REPO_NAME_REASON = '仓库所有者 / 仓库名非法（不能为空，也不能是 . 或 .. 这类纯点号），'
  + '请到设置页「GitHub 消息仓库」修正';

function parseIsoMillis(v) {
  const s = str(v).trim();
  if (!s) return 0;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

// ===== 日期（全部按本机时区，与源头仓库的 ts 口径一致）=====

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function localDateKey(d = new Date()) {
  const dt = d instanceof Date ? d : new Date(d);
  return dt.getFullYear() + '-' + pad2(dt.getMonth() + 1) + '-' + pad2(dt.getDate());
}

function parseDateKey(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return dt;
}

function shiftDateKey(key, deltaDays) {
  const dt = parseDateKey(key);
  if (!dt) return key;
  dt.setDate(dt.getDate() + deltaDays);
  return localDateKey(dt);
}

function daysBetween(fromKey, toKey) {
  const a = parseDateKey(fromKey);
  const b = parseDateKey(toKey);
  if (!a || !b) return 0;
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

// 本机时区 ISO 8601 周（周一为一周之始）：周文件回退时要用
export function isoWeekKeyOfDateKey(dateKey) {
  const d = parseDateKey(dateKey);
  if (!d) return '';
  const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - dayNum + 3);
  const isoYear = date.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(isoYear, 0, 4));
  const firstDayNum = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDayNum + 3);
  const week = 1 + Math.round((date - firstThursday) / 604800000);
  return isoYear + '-W' + pad2(week);
}

// id 自带日期前缀（20261226-2112-a1b2c3d4）；解析失败返回 null（调用方保守保留）
function idDateMillis(id) {
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(String(id || ''));
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const t = new Date(y, mo - 1, d).getTime();
  return Number.isFinite(t) ? t : null;
}

// 30 天清理：解析失败的 id 一律保留（保守，宁可多留几条 id 也不误删去重键）
export function pruneIdList(ids, now = Date.now()) {
  const today = parseDateKey(localDateKey(new Date(now)));
  const cutoff = (today ? today.getTime() : now) - (ID_RETENTION_DAYS - 1) * 86400000;
  const out = [];
  const seen = new Set();
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    const t = idDateMillis(id);
    if (t !== null && t < cutoff) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function strArray(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  const seen = new Set();
  for (const s of v) {
    if (typeof s !== 'string' || !s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

// ===== 配置（独立键 githubMessages，绝不含令牌）=====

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

// 保存前校验：仓库必须可达且 **必须是私有仓库**。
// 行为变更（v0.6.0）：旧版对公开仓库只告警并保存，现在一律拒绝保存——
// 消息内容会整段进笔记并随七牛 / 备份链路外发，公开仓库是不可逆外泄面。
export async function validateMessagesRepo(token, owner, repo) {
  // 仓库名非法直接抛错，不发任何请求（避免落到被 URL 规范化吃掉一层的错误端点）
  if (isBadRepoName(owner) || isBadRepoName(repo)) {
    throw apiError(BAD_REPO_NAME_REASON, 'invalid-name', 0);
  }
  const data = await ghGet('/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo), token);
  if (data.notFound) throw apiError('仓库不存在或令牌无权访问（404）', 'notfound', 404);
  const body = data.data;
  if (!body || typeof body !== 'object' || !body.full_name) {
    throw apiError('仓库不存在或令牌无权访问', 'notfound', 404);
  }
  if (body.private !== true) {
    throw apiError('该仓库不是私有仓库，已拒绝保存（消息内容会进笔记并外发，公开仓库不可逆）', 'private', 0);
  }
  return {
    private: true,
    fullName: body.full_name,
    defaultBranch: typeof body.default_branch === 'string' && body.default_branch ? body.default_branch : 'main',
  };
}

// ===== 状态（独立键 messageInbox + 指纹 messageInboxTitles）=====
//
// messageInbox 的落盘形状：
//   { noteId, pulledIds, deletedIds, lastPullAt, lastPullError, supersededMap }
// readInboxState() / writeInboxState() 的**返回值**保持五字段形状（noteId / pulledIds /
// deletedIds / lastPullAt / lastPullError），更正关系用独立的 readSupersededMap() 读、
// 随 writeInboxState(state.supersededMap) 一起落盘——这样既把关系持久化在同一个状态键里，
// 又不改变既有读侧契约。

export function emptyInboxState() {
  return { noteId: '', pulledIds: [], deletedIds: [], lastPullAt: 0, lastPullError: '' };
}

// 更正关系表归一化：键值都必须是合法 id，否则整条丢弃（不抛错）
export function normalizeSupersededMap(v) {
  const out = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const k of Object.keys(v)) {
    const oldId = typeof k === 'string' ? k : '';
    const newId = typeof v[k] === 'string' ? v[k] : '';
    if (!oldId || oldId.length > MAX_ID_LEN || !ID_RE.test(oldId)) continue;
    if (!newId || newId.length > MAX_ID_LEN || !ID_RE.test(newId)) continue;
    out[oldId] = newId;
  }
  return out;
}

// 更正关系表与 id 列表同样按日期前缀做 30 天清理（解析失败保守保留）
export function pruneSupersededMap(map, now = Date.now()) {
  const src = normalizeSupersededMap(map);
  const keep = new Set(pruneIdList(Object.keys(src), now));
  const keys = Object.keys(src).filter((k) => keep.has(k));
  const out = {};
  const start = Math.max(0, keys.length - MAX_SUPERSEDED_MAP);
  for (let i = start; i < keys.length; i++) out[keys[i]] = src[keys[i]];
  return out;
}

export async function readSupersededMap() {
  const r = await chrome.storage.local.get(STATE_KEY);
  const s = (r && r[STATE_KEY]) || {};
  return normalizeSupersededMap(s.supersededMap);
}

export async function readInboxState() {
  const r = await chrome.storage.local.get(STATE_KEY);
  const s = (r && r[STATE_KEY]) || {};
  return {
    noteId: typeof s.noteId === 'string' ? s.noteId : '',
    pulledIds: strArray(s.pulledIds),
    deletedIds: strArray(s.deletedIds),
    lastPullAt: Number.isFinite(s.lastPullAt) ? s.lastPullAt : 0,
    lastPullError: typeof s.lastPullError === 'string' ? s.lastPullError : '',
  };
}

export async function writeInboxState(state) {
  const next = {
    noteId: typeof state.noteId === 'string' ? state.noteId : '',
    pulledIds: strArray(state.pulledIds),
    deletedIds: strArray(state.deletedIds),
    lastPullAt: Number.isFinite(state.lastPullAt) ? state.lastPullAt : 0,
    lastPullError: typeof state.lastPullError === 'string' ? state.lastPullError : '',
  };
  // 更正关系：入参带 supersededMap 就用入参（已归一化），否则保留 storage 里已有的，
  // 绝不因为一次普通状态写（如失败留痕）把关系表抹掉。
  let map;
  if (state && state.supersededMap !== undefined) {
    map = normalizeSupersededMap(state.supersededMap);
  } else {
    map = await readSupersededMap();
  }
  await chrome.storage.local.set({ [STATE_KEY]: { ...next, supersededMap: map } });
  return next;
}

export async function readInboxTitles() {
  const r = await chrome.storage.local.get(TITLES_KEY);
  const t = (r && r[TITLES_KEY]) || {};
  const out = {};
  for (const k of Object.keys(t)) {
    if (typeof t[k] === 'string' && t[k]) out[k] = t[k];
  }
  return out;
}

export async function writeInboxTitles(titles) {
  const src = titles && typeof titles === 'object' ? titles : {};
  const out = {};
  for (const k of Object.keys(src)) {
    if (typeof src[k] === 'string' && src[k]) out[k] = src[k];
  }
  await chrome.storage.local.set({ [TITLES_KEY]: out });
  return out;
}

export async function readInboxStatusSummary() {
  const state = await readInboxState();
  return {
    noteId: state.noteId,
    lastPullAt: state.lastPullAt,
    lastPullError: state.lastPullError,
    pulledCount: state.pulledIds.length,
    deletedCount: state.deletedIds.length,
  };
}

// 「恢复已删」：从墓碑移除，下次拉取重新累加（只对拉取窗口内的消息有效）
export async function restoreDeletedIds() {
  const state = await readInboxState();
  const restored = state.deletedIds.length;
  const next = await writeInboxState({ ...state, deletedIds: [] });
  return { ok: true, restored, state: next };
}

// 「重置消息箱」：清空去重 / 墓碑 / 指纹 / 更正关系，从头拉
// （关系表以「键不存在」的形式清空，保持与五字段状态同形状的落盘结果）
export async function resetInboxState() {
  const next = emptyInboxState();
  await chrome.storage.local.set({ [STATE_KEY]: next, [TITLES_KEY]: {} });
  return next;
}

export async function cleanupLegacyKeys() {
  try {
    await chrome.storage.local.remove(LEGACY_KEYS);
  } catch (_) { /* 清理失败不影响主流程 */ }
}

// ===== 跨窗口拉取锁（多窗口同时打开时防重复累加）=====

export async function acquirePullLock(ttl = PULL_LOCK_TTL_MS) {
  const id = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  const cur = (await chrome.storage.local.get(LOCK_KEY))[LOCK_KEY];
  if (cur && typeof cur.at === 'number' && Date.now() - cur.at < ttl) return null;
  await chrome.storage.local.set({ [LOCK_KEY]: { at: Date.now(), id } });
  const again = (await chrome.storage.local.get(LOCK_KEY))[LOCK_KEY];
  if (!again || again.id !== id) return null;
  return id;
}

export async function releasePullLock(id) {
  if (!id) return;
  try {
    const cur = (await chrome.storage.local.get(LOCK_KEY))[LOCK_KEY];
    if (cur && cur.id === id) await chrome.storage.local.remove(LOCK_KEY);
  } catch (_) { /* 锁残留会随 TTL 过期，不阻塞 */ }
}

// ===== GitHub 只读封装（只有 GET）=====

function humanError(e) {
  const kind = e && e.kind;
  if (kind === 'auth') return '令牌失效或未授权该仓库（401/403）：请确认 fine-grained PAT 已勾选该消息仓库的 Contents 读权限';
  if (kind === 'ratelimit') return 'GitHub 接口限流（已重试 2 次仍失败），请稍后再试';
  if (kind === 'network') return (e && e.message) || '网络失败';
  if (kind === 'format') return (e && e.message) || '消息文件格式异常，已整批拒绝';
  if (kind === 'server') return 'GitHub 服务异常（5xx），请稍后重试';
  if (kind === 'notfound') return (e && e.message) || '仓库不存在或令牌无权访问（404）';
  return '拉取消息失败：' + msgOf(e);
}

async function ghGetOnce(path, token, opts = {}) {
  const headers = {
    Accept: opts.raw ? 'application/vnd.github.raw' : 'application/vnd.github+json',
    Authorization: 'Bearer ' + token,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  let res;
  try {
    res = await fetchWithTimeout(API_ROOT + path, { method: 'GET', headers }, REQUEST_TIMEOUT_MS);
  } catch (e) {
    throw apiError('网络失败：' + msgOf(e), 'network', 0, true);
  }
  if (res.status === 404) return { notFound: true };
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const remaining = res.headers && typeof res.headers.get === 'function'
      ? res.headers.get('x-ratelimit-remaining') : null;
    const rateLimited = res.status === 429
      || (res.status === 403 && (remaining === '0' || /rate limit/i.test(text)));
    if (rateLimited) throw apiError('GitHub 接口限流（' + res.status + '）', 'ratelimit', res.status, true);
    if (res.status === 401 || res.status === 403) {
      throw apiError('令牌失效或未授权该仓库（' + res.status + '）', 'auth', res.status, false);
    }
    if (res.status >= 500) throw apiError('GitHub 服务异常（' + res.status + '）', 'server', res.status, true);
    throw apiError('GitHub API ' + res.status + ' ' + String(text).slice(0, 200), 'api', res.status, false);
  }
  if (opts.raw) return { text: await res.text() };
  const data = await res.json().catch(() => null);
  if (data === null) throw apiError('GitHub 响应不是合法 JSON', 'api', res.status, false);
  return { data };
}

async function ghGet(path, token, opts = {}) {
  let last = null;
  for (let i = 0; i < RETRY_DELAYS.length; i++) {
    if (RETRY_DELAYS[i] > 0) await sleep(RETRY_DELAYS[i]);
    try {
      return await ghGetOnce(path, token, opts);
    } catch (e) {
      last = e;
      if (!e || !e.retryable || i === RETRY_DELAYS.length - 1) throw e;
    }
  }
  throw last;
}

function decodeBase64Utf8(b64) {
  const bin = atob(String(b64 || '').replace(/\s+/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return dec.decode(bytes);
}

// 读仓库文件文本；文件不存在（404）返回 null，不报错
async function fetchRepoFileText(auth, path) {
  const apiPath = '/repos/' + encodeURIComponent(auth.owner) + '/' + encodeURIComponent(auth.repo)
    + '/contents/' + path.split('/').map((seg) => encodeURIComponent(seg)).join('/')
    + '?ref=' + encodeURIComponent(auth.branch);
  const first = await ghGet(apiPath, auth.token);
  if (first.notFound) return null;
  const data = first.data;
  if (data && typeof data.content === 'string' && data.content) {
    if (!data.encoding || data.encoding === 'base64') return decodeBase64Utf8(data.content);
  }
  // 大文件（>1MB）Contents API 不内联内容：改用 raw 媒体类型再取一次
  const raw = await ghGet(apiPath, auth.token, { raw: true });
  if (raw.notFound) return null;
  return typeof raw.text === 'string' ? raw.text : null;
}

function parseMessageArray(text, path) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw apiError('消息文件不是合法 JSON，已整批拒绝：' + path, 'format', 0, false);
  }
  if (!Array.isArray(data)) {
    throw apiError('消息文件不是消息数组，已整批拒绝：' + path, 'format', 0, false);
  }
  return data;
}

// ===== 单条归一化 =====

function headTextOf(item) {
  const parts = [];
  if (item.site) parts.push(item.site);
  if (item.category) parts.push(item.category);
  if (item.highPriority) parts.push('🔥');
  return '【' + (parts.length ? parts.join(' · ') : '消息') + '】' + item.title
    + (item.expired ? '（已过期）' : '');
}

// 缺 id 的条目一律跳过（id 是去重与防复活的唯一键）；缺标题用 id 兜底；
// 缺链接 / 非 http(s) 链接不渲染链接行。
// id 校验口径（F4）：**先校验原值、再校验 trim 后的值，两者不一致即判为无效条目**
// ——带首尾空白的 id 若先 trim 再校验，会与真正的同名 id 撞车并被静默丢弃，
// 用户完全无感知；这里显式拒绝并计入 skippedInvalid。
function normalizeItem(raw, now) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: '条目不是对象' };
  }
  const rawId = str(raw.id);
  if (!rawId) return { ok: false, reason: '缺少 id' };
  const rawOk = rawId.length <= MAX_ID_LEN && ID_RE.test(rawId);
  const trimmedId = rawId.trim();
  const trimmedOk = trimmedId.length <= MAX_ID_LEN && ID_RE.test(trimmedId);
  if (trimmedId !== rawId || rawOk !== trimmedOk) {
    return { ok: false, reason: 'id 含首尾空白（trim 后与原值不一致）：' + JSON.stringify(rawId.slice(0, 40)) };
  }
  if (!rawOk) {
    return { ok: false, reason: 'id 含非法字符或超长：' + rawId.slice(0, 40) };
  }
  const id = rawId;
  const title = str(raw.title).trim() || id;
  const body = str(raw.body);
  const urlRaw = str(raw.url).trim();
  const url = /^https?:\/\//i.test(urlRaw) ? urlRaw : '';
  const ts = str(raw.ts) || str(raw.created_at);
  const tsMillis = parseIsoMillis(ts);
  const expiresAt = parseIsoMillis(raw.expires_at);
  const tags = Array.isArray(raw.tags)
    ? raw.tags.map((t) => str(t).trim()).filter(Boolean).slice(0, 20) : [];
  // 更正关系：非法 id 逐个忽略并计数（上层给 warning），不抛错
  let invalidSupersedes = 0;
  const supersedes = [];
  for (const s of Array.isArray(raw.supersedes) ? raw.supersedes : []) {
    const sid = str(s);
    if (!sid || sid.length > MAX_ID_LEN || !ID_RE.test(sid)) { invalidSupersedes++; continue; }
    if (supersedes.length < 20) supersedes.push(sid);
  }
  const priority = str(raw.priority).trim().toLowerCase();
  const item = {
    id,
    title,
    body,
    url,
    site: str(raw.site).trim(),
    category: str(raw.category).trim(),
    source: str(raw.source).trim(),
    tags,
    priority,
    highPriority: priority === 'high',
    expiresAt,
    expired: expiresAt > 0 && expiresAt < now,
    supersedes,
    ts,
    tsMillis,
  };
  item.headText = headTextOf(item);
  return { ok: true, item, invalidSupersedes };
}

// ===== 敏感信息扫描（只提示，不拦截同步）=====

const SENSITIVE_RULES = [
  { kind: '手机号', re: /(?<!\d)1[3-9]\d{9}(?!\d)/ },
  { kind: '密钥', re: /(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/ },
];

export function scanSensitive(text) {
  const s = String(text == null ? '' : text);
  const kinds = [];
  for (const rule of SENSITIVE_RULES) {
    if (rule.re.test(s)) kinds.push(rule.kind);
  }
  return kinds;
}

// ===== 拉取（只读；不写笔记，追加由页面侧做）=====

function normalizeDateList(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const key = str(raw).trim();
    if (!key || seen.has(key)) continue;
    if (!parseDateKey(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= MAX_MANUAL_DATES) break;
  }
  return out;
}

// 返回 { ok, configured, state, titles, items, supersededIds, supersededMap, sensitive, warnings, ... }
// 失败时 ok=false 且 **不产生任何追加**：笔记与状态保持原样。
export async function pullInboxMessages(opts = {}) {
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  const extraDates = normalizeDateList(opts.extraDates);
  let backup;
  let cfg;
  try {
    backup = await getGithubBackupConfig();
    cfg = await getMessagesConfig();
  } catch (e) {
    return { ok: false, configured: false, kind: 'storage', reason: '读取本地配置失败：' + msgOf(e) };
  }
  const owner = cfg.owner || backup.owner || '';
  if (!backup.token || !owner || !cfg.repo) {
    return {
      ok: false,
      configured: false,
      kind: 'not-configured',
      reason: '未配置消息仓库：请到设置页「GitHub 消息仓库」填写所有者 / 仓库名 / 分支并保存',
    };
  }
  // F5：`.` / `..` / 纯点号组合会被 URL 规范化吃掉一层路径 → 请求落到错误端点 → 静默 0 条。
  // 这里显式报错且**不发任何请求**。
  if (isBadRepoName(owner) || isBadRepoName(cfg.repo)) {
    return { ok: false, configured: true, kind: 'invalid-name', reason: BAD_REPO_NAME_REASON };
  }
  const auth = { token: backup.token, owner, repo: cfg.repo, branch: cfg.branch || 'main' };

  let state;
  let titles;
  let storedMap;
  try {
    state = await readInboxState();
    titles = await readInboxTitles();
    storedMap = await readSupersededMap();
  } catch (e) {
    return { ok: false, configured: true, kind: 'storage', reason: '读取消息箱状态失败：' + msgOf(e) };
  }
  const pruned = {
    ...state,
    pulledIds: pruneIdList(state.pulledIds, now),
    deletedIds: pruneIdList(state.deletedIds, now),
  };
  const warnings = [];

  // —— 日期窗口：今天 + 昨天；断档按 lastPullAt 逐日补到今天，上限 7 天 ——
  const today = localDateKey(new Date(now));
  const yesterday = shiftDateKey(today, -1);
  const wanted = new Set([today, yesterday]);
  let catchUpDays = 0;
  let truncated = false;
  if (pruned.lastPullAt > 0) {
    const lastKey = localDateKey(new Date(pruned.lastPullAt));
    catchUpDays = Math.max(0, daysBetween(lastKey, today));
    if (catchUpDays > MAX_BACKFILL_DAYS - 1) {
      truncated = true;
      warnings.push('距上次拉取已 ' + catchUpDays + ' 天，仅自动补拉最近 ' + MAX_BACKFILL_DAYS
        + ' 天；更早的消息请用「按日期补拉」');
    }
    const startOffset = Math.min(catchUpDays, MAX_BACKFILL_DAYS - 1);
    for (let i = startOffset; i >= 1; i--) wanted.add(shiftDateKey(today, -i));
  }
  for (const d of extraDates) wanted.add(d);
  const dates = Array.from(wanted).sort();

  const rawEntries = [];
  const dayFiles = [];
  const weekKeys = new Set();
  try {
    for (const dateKey of dates) {
      const path = DIR + dateKey + '.json';
      const text = await fetchRepoFileText(auth, path);
      if (text != null) {
        dayFiles.push(path);
        for (const raw of parseMessageArray(text, path)) rawEntries.push({ raw, filterDate: false });
      }
      // F3：**无论当天文件是否存在都查周文件**。旧实现只在 day 404 时回退，
      // 一旦源头同时写了 day 与 week 且 day 少一条，那条就永久漏（按日期补拉也救不回）。
      // 合并后按 id 去重，不会重复累加；代价只是每窗口多 1 次 GET。
      weekKeys.add(isoWeekKeyOfDateKey(dateKey));
    }
    for (const weekKey of Array.from(weekKeys).sort()) {
      const path = DIR + weekKey + '.json';
      const text = await fetchRepoFileText(auth, path);
      if (text == null) continue; // 该周文件也不存在：视为 0 条
      for (const raw of parseMessageArray(text, path)) rawEntries.push({ raw, filterDate: true });
    }
  } catch (e) {
    // 网络 / 鉴权 / 格式错误：整批失败，不半导入
    return {
      ok: false,
      configured: true,
      kind: (e && e.kind) || 'api',
      reason: humanError(e),
      state: pruned,
      titles,
    };
  }

  const known = new Set([...pruned.pulledIds, ...pruned.deletedIds]);
  const seenInBatch = new Set();
  const fresh = [];
  const invalidReasons = [];
  // 更正关系：把**本批所有条目**（含已拉取过的、窗口外的）的 supersedes 并入关系表，
  // 累积不覆盖；这样 old→new / new→old / 同批到达三种顺序都能补上「已被更正」标记。
  const batchMap = {};
  const supersededIds = [];
  let invalidSupersedes = 0;
  let scanned = 0;
  let skippedInvalid = 0;
  let skippedUndated = 0;
  let mergedFromWeek = 0;
  for (const entry of rawEntries) {
    scanned++;
    const norm = normalizeItem(entry.raw, now);
    if (!norm.ok) {
      skippedInvalid++;
      if (invalidReasons.length < 5) invalidReasons.push(norm.reason);
      continue;
    }
    const item = norm.item;
    invalidSupersedes += norm.invalidSupersedes || 0;
    for (const oldId of item.supersedes) {
      batchMap[oldId] = item.id;
      if (!supersededIds.includes(oldId)) supersededIds.push(oldId);
    }
    if (entry.filterDate) {
      // 周文件按 ts 日期过滤；ts 解析不出来的条目无法归属日期，跳过并计数
      const key = item.tsMillis > 0 ? localDateKey(new Date(item.tsMillis)) : '';
      if (!key || !wanted.has(key)) { skippedUndated++; continue; }
    }
    if (known.has(item.id) || seenInBatch.has(item.id)) continue;
    seenInBatch.add(item.id);
    if (entry.filterDate) mergedFromWeek++;
    fresh.push(item);
  }
  fresh.sort((a, b) => (a.tsMillis - b.tsMillis) || a.id.localeCompare(b.id));

  const supersededMap = pruneSupersededMap({ ...storedMap, ...batchMap }, now);

  const sensitive = [];
  for (const it of fresh) {
    const kinds = scanSensitive([it.title, it.body, it.url].join('\n'));
    if (kinds.length) sensitive.push({ id: it.id, kinds });
  }
  if (skippedInvalid) {
    warnings.push('跳过 ' + skippedInvalid + ' 条无效条目（' + invalidReasons.join('；') + '）');
  }
  if (skippedUndated) {
    warnings.push('周文件中有 ' + skippedUndated + ' 条不在本次日期窗口内，已忽略');
  }
  if (invalidSupersedes) {
    warnings.push('更正关系中有 ' + invalidSupersedes + ' 个非法 id 已忽略');
  }
  if (mergedFromWeek) {
    warnings.push('从周文件合并补齐 ' + mergedFromWeek + ' 条（day 文件未覆盖）');
  }

  return {
    ok: true,
    configured: true,
    state: pruned,
    titles,
    items: fresh,
    scanned,
    skippedInvalid,
    skippedUndated,
    supersededIds,
    supersededMap,
    invalidSupersedes,
    mergedFromWeek,
    sensitive,
    warnings,
    catchUp: { days: catchUpDays, truncated },
    dates,
    dayFiles,
    weeks: Array.from(weekKeys).sort(),
  };
}

// ===== 笔记 HTML 纯函数（块拼装 / 标记 / 墓碑）=====

export function buildMessageBlockHtml(item) {
  const lines = [escapeHtml(item.headText || item.title || item.id)];
  const body = String(item.body || '').replace(/\r\n?/g, '\n');
  for (const ln of body.split('\n')) {
    if (ln.trim()) lines.push(escapeHtml(ln));
  }
  if (item.url) lines.push('原帖：' + escapeHtml(item.url));
  if (item.supersedes && item.supersedes.length) {
    lines.push('⚠️ 更正旧消息：' + escapeHtml(item.supersedes.join('、')));
  }
  if (item.tags && item.tags.length) lines.push('标签：' + escapeHtml(item.tags.join('、')));
  // 标记行独占一行（<!-- msg:id --><br>），块首第一行即标记行
  return '<div><!-- msg:' + item.id + ' --><br>' + lines.join('<br>') + '</div>';
}

export function appendBlocksToHtml(html, blocks) {
  const base = String(html == null ? '' : html);
  const add = (Array.isArray(blocks) ? blocks : []).join('');
  return add ? base + add : base;
}

export function extractMarkerIds(html) {
  const out = [];
  const re = new RegExp(MARKER_SRC, 'g');
  const s = String(html == null ? '' : html);
  let m;
  while ((m = re.exec(s)) !== null) out.push(m[1]);
  return out;
}

export function plainTextOf(html) {
  return String(html == null ? '' : html)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|blockquote|pre|tr)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function normalizeForMatch(s) {
  return String(s == null ? '' : s).replace(/\s+/g, '');
}

// 墓碑扫描（两道闸）：
//  ① 笔记里一个标记行都没有 → 标记体系失效，跳过扫描并提示（绝不全部入墓碑）；
//  ② 单条只认「整块消失」：标记行缺失但块首文本指纹仍在 → 视为降级为普通文本，不入墓碑；
//     没有指纹的 id 同样保守保留。
export function scanTombstones(html, state, titles) {
  const next = {
    ...state,
    pulledIds: [...strArray(state && state.pulledIds)],
    deletedIds: [...strArray(state && state.deletedIds)],
  };
  const markers = extractMarkerIds(html);
  if (!markers.length) {
    return {
      state: next,
      moved: [],
      gate: 'no-markers',
      warning: '笔记里没有找到任何消息标记行，已跳过删除检测（不会把消息记为已删）',
    };
  }
  const present = new Set(markers);
  const text = normalizeForMatch(plainTextOf(html));
  const titleMap = titles && typeof titles === 'object' ? titles : {};
  const moved = [];
  next.pulledIds = next.pulledIds.filter((id) => {
    if (present.has(id)) return true;
    const fp = typeof titleMap[id] === 'string' ? normalizeForMatch(titleMap[id]) : '';
    if (!fp || text.includes(fp)) return true;
    moved.push(id);
    return false;
  });
  for (const id of moved) {
    if (!next.deletedIds.includes(id)) next.deletedIds.push(id);
  }
  return { state: next, moved, gate: 'ok', warning: '' };
}

// 更正标记：在旧块标记行后插入「⚠️已被更正」独立行。
// 只插入，不删除、不改用户编辑过的任何内容；已标记过的重复调用不叠加。
export function markSupersededInHtml(html, ids) {
  let out = String(html == null ? '' : html);
  const marked = [];
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== 'string' || !ID_RE.test(id)) continue;
    const re = new RegExp('<!--\\s*msg:' + escapeRegExp(id) + '\\s*-->');
    const m = re.exec(out);
    if (!m) continue;
    const insertAt = m.index + m[0].length;
    const after = out.slice(insertAt, insertAt + 240);
    if (after.includes(SUPERSEDED_MARK)) continue;
    out = out.slice(0, insertAt) + '<br>' + SUPERSEDED_MARK + out.slice(insertAt);
    marked.push(id);
  }
  return { html: out, marked };
}

// ===== 页面侧 DOM 工具（只在页面上下文调用）=====

export function captureSelectionOffsets(root) {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !root) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const start = offsetOf(root, range.startContainer, range.startOffset);
  const end = offsetOf(root, range.endContainer, range.endOffset);
  return { start: Math.min(start, end), end: Math.max(start, end) };
}

function offsetOf(root, container, offset) {
  try {
    const r = document.createRange();
    r.setStart(root, 0);
    r.setEnd(container, offset);
    return r.toString().length;
  } catch (_) {
    return 0;
  }
}

function textNodesOf(root) {
  const out = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  let n = walker.nextNode();
  while (n) {
    out.push(n);
    n = walker.nextNode();
  }
  return out;
}

export function restoreSelectionOffsets(root, offsets) {
  if (!root || !offsets) return;
  const nodes = textNodesOf(root);
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  let acc = 0;
  let startSet = false;
  let endSet = false;
  for (const node of nodes) {
    const len = node.length;
    if (!startSet && offsets.start <= acc + len) {
      range.setStart(node, Math.max(0, offsets.start - acc));
      startSet = true;
    }
    if (startSet && !endSet && offsets.end <= acc + len) {
      range.setEnd(node, Math.max(0, offsets.end - acc));
      endSet = true;
      break;
    }
    acc += len;
  }
  const last = nodes.length ? nodes[nodes.length - 1] : null;
  if (!startSet) {
    if (last) range.setStart(last, last.length); else range.setStart(root, 0);
  }
  if (!endSet) {
    if (last) range.setEnd(last, last.length); else range.setEnd(root, 0);
  }
  sel.removeAllRanges();
  sel.addRange(range);
}

// 光标所在块 = 直接挂在编辑器根下的元素
export function findBlockOf(editorEl, node) {
  let cur = node;
  while (cur && cur !== editorEl) {
    if (cur.parentNode === editorEl && cur.nodeType === 1) return cur;
    cur = cur.parentNode;
  }
  return null;
}

function blockLines(block) {
  const lines = [[]];
  const walk = (node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) {
        lines[lines.length - 1].push(child);
      } else if (child.nodeType === 1 && child.tagName === 'BR') {
        lines.push([]);
      } else if (child.nodeType === 8) {
        // 注释（标记行）不算文本
      } else if (child.nodeType === 1) {
        walk(child);
      }
    }
  };
  walk(block);
  return lines;
}

function lineText(nodes) {
  return nodes.map((n) => n.textContent).join('');
}

function isAnnotationLine(text) {
  const t = String(text || '').trim();
  return t === '' || t === SUPERSEDED_MARK;
}

// 「块首第一行」= 跳过标记行 / 已被更正注解行后的第一条真实文本行
function firstContentLine(block) {
  for (const nodes of blockLines(block)) {
    const text = lineText(nodes);
    if (isAnnotationLine(text)) continue;
    return nodes;
  }
  return null;
}

export function isBlockKept(block) {
  if (!block) return false;
  const nodes = firstContentLine(block);
  return !!nodes && lineText(nodes).startsWith(KEEP_MARK);
}

// 「标记保留」：切换光标所在块首第一行的行首符号（★ 保留 / 无标记 / ✕ 不要）
export function toggleKeepAtCursor(editorEl) {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !editorEl) {
    return { ok: false, reason: '请先把光标放在某条消息的文字上' };
  }
  const node = sel.anchorNode;
  if (!node || !editorEl.contains(node)) {
    return { ok: false, reason: '请先把光标放在某条消息的文字上' };
  }
  const block = findBlockOf(editorEl, node);
  if (!block) return { ok: false, reason: '光标不在消息块内（请点在某条消息的文字上）' };
  const nodes = firstContentLine(block);
  if (!nodes || !nodes.length) return { ok: false, reason: '该块没有可标记的首行文字' };
  const target = nodes[0];
  const text = target.textContent;
  if (text.startsWith(KEEP_MARK)) {
    target.textContent = text.slice(1).replace(/^\s+/, '');
  } else if (text.startsWith(DROP_MARK)) {
    target.textContent = KEEP_MARK + text.slice(1).replace(/^\s+/, '');
  } else {
    target.textContent = KEEP_MARK + text;
  }
  return { ok: true, kept: target.textContent.startsWith(KEEP_MARK) };
}

// 归档：首行带 ★ 的块留下，其余整块清除（墓碑保证不复活）
export function archiveInboxHtml(html) {
  const box = document.createElement('div');
  box.innerHTML = String(html == null ? '' : html);
  let kept = 0;
  let removed = 0;
  Array.from(box.childNodes).forEach((node) => {
    if (node.nodeType === 1) {
      if (isBlockKept(node)) { kept++; return; }
      node.remove();
      removed++;
    } else if (node.nodeType === 3) {
      if (!node.textContent.trim()) node.remove();
    } else if (node.nodeType === 8) {
      node.remove();
      removed++;
    }
  });
  return { html: box.innerHTML, kept, removed };
}
