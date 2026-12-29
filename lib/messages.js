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
import { HIDDEN_INBOX_TITLE } from './hidden-notes.js';

const API_ROOT = 'https://api.github.com';
const CONFIG_KEY = 'githubMessages';
const STATE_KEY = 'messageInbox';
const DIR = 'messages/';
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;
const MARKER_SRC = '<!--\\s*msg:([A-Za-z0-9][A-Za-z0-9_.-]{0,119})\\s*-->';
// 推送端 FORMAT.md v1.1 的 ts / created_at：定长含秒、固定 +08:00 偏移。
// 命中时直接展示其字面时间（推送时间），不做本机时区换算。
// 兼容推送端格式漂移：无秒、带毫秒、Z 或任意时区偏移都认（原样展示仅限 +08:00）
const PUSH_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d{1,6})?(Z|[+-]\d{2}:?\d{2})?$/i;
const TIMEOUT = 30000;
const RETRY_DELAYS = [0, 800, 2000];
const ID_RETENTION_DAYS = 30;
// 断档补拉上限：距上次成功拉取超过这么多天时，只补最近这么多天（v0.7.5，走查第 12/13 条）
const MAX_CATCHUP_DAYS = 7;
const dec = new TextDecoder('utf-8');

export const MAX_AUTHOR = 40;
// 消息箱专用笔记标题。单一事实源在 hidden-notes.js（同步层据此识别走块级合并的隐藏笔记），
// 这里只是面向页面层的旧名别名（v0.7.12 收敛重复常量）
export const INBOX_NOTE_TITLE = HIDDEN_INBOX_TITLE;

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

// ===== 日期（Asia/Shanghai 口径，与推送端日/周文件命名一致）=====
// 推送端按上海日期写 messages/YYYY-MM-DD.json；本机时区不是上海时，
// 用本机日期拉文件会错一天、ts 日期过滤也会错位。统一用 Intl 指定时区计算，
// 本机就是上海时区时行为与旧版完全一致。
const SHANGHAI_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
function shanghaiParts(d) {
  const dt = d instanceof Date ? d : new Date(d);
  if (!Number.isFinite(dt.getTime())) return null;
  const out = {};
  for (const part of SHANGHAI_FMT.formatToParts(dt)) out[part.type] = part.value;
  return out;
}
export function shanghaiDateKey(d = new Date()) {
  const p = shanghaiParts(d);
  return p ? p.year + '-' + p.month + '-' + p.day : '';
}

function parseDateKey(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
  if (!m) return null;
  // 用 UTC 午夜表示纯日期：比较/加减天数不受本机时区与夏令时影响
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return dt.getUTCFullYear() === Number(m[1]) && dt.getUTCMonth() === Number(m[2]) - 1
    && dt.getUTCDate() === Number(m[3]) ? dt : null;
}

function shiftDateKey(key, deltaDays) {
  const dt = parseDateKey(key);
  if (!dt) return key;
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.getUTCFullYear() + '-' + pad2(dt.getUTCMonth() + 1) + '-' + pad2(dt.getUTCDate());
}

function isoWeekKeyOfDateKey(dateKey) {
  const d = parseDateKey(dateKey);
  if (!d) return '';
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7) + 3);
  const isoYear = date.getUTCFullYear();
  const th = new Date(Date.UTC(isoYear, 0, 4));
  th.setUTCDate(th.getUTCDate() - ((th.getUTCDay() + 6) % 7) + 3);
  return isoYear + '-W' + pad2(1 + Math.round((date - th) / 604800000));
}

function idDateMillis(id) {
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(String(id || ''));
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(t) ? t : null;
}

function pruneIdList(ids, days = ID_RETENTION_DAYS, max = 0) {
  const today = parseDateKey(shanghaiDateKey());
  const cutoff = (today ? today.getTime() : Date.now()) - (days - 1) * 86400000;
  const futureLimit = (today ? today.getTime() : Date.now()) + 86400000;
  return strArray(ids).filter((id) => {
    const t = idDateMillis(id);
    // 未来超过 1 天的 id 是脏数据/时钟错误，永不剪枝会让状态表只增不减，直接剪掉
    return t === null || (t >= cutoff && t <= futureLimit);
  }).slice(max > 0 ? -max : undefined);
  // 墓碑 deletedIds 用 180 天+上限5000（调用处传参）：30天剪掉后回填旧消息会复活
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
  const changed = old.owner !== next.owner || old.repo !== next.repo || old.branch !== next.branch;
  await chrome.storage.local.set({ [CONFIG_KEY]: next });
  if (changed && (old.owner || old.repo)) {
    // 换消息仓库/分支：旧仓库的去重表、墓碑、拉取戳对新仓库无意义，
    // 不重置会把新仓库同 id 消息误判已拉/已删、补拉窗口也按旧戳算。
    // 保留 noteId 与笔记旧块：新仓库消息重新拉取时靠块内 msg 标记去重，
    // 已在笔记里的不重复追加。inNoteIds 按现有笔记标记立即重建（不能清空等下次拉取：
    // 首次拉取前用户手动删旧块时，墓碑扫描 seenBefore 为空、删掉的 id 不入墓碑，
    // 新仓库窗口内有同 id 就会复活）
    const st = await readInboxState();
    let inNoteIds = [];
    try {
      const r = await chrome.storage.local.get('notes');
      const note = r && r.notes && st.noteId ? r.notes[st.noteId] : null;
      if (note && typeof note.content === 'string') inNoteIds = extractMarkerIds(note.content);
    } catch (_) { /* 读不到笔记：退化为空快照，下次拉取重建 */ }
    await writeInboxState({
      noteId: st.noteId, pulledIds: [], deletedIds: [], inNoteIds,
      lastPullAt: 0, lastPullError: '',
    });
  }
  return next;
}

function isBadRepoName(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  return !s || /^\.+$/.test(s); // `.` / `..` 会被 URL 规范化吃掉一层路径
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
    // 与拉取入口同口径剪枝：直接写状态（删除/编辑路径）也不能绕过上限持续增长
    pulledIds: pruneIdList(s.pulledIds),
    deletedIds: pruneIdList(s.deletedIds, 180, 5000),
    lastPullAt: Number.isFinite(s.lastPullAt) ? s.lastPullAt : 0,
    lastPullError: typeof s.lastPullError === 'string' ? s.lastPullError : '',
  };
  // inNoteIds 仅在调用方明确给出数组时落盘（空数组也算）：旧版状态是 null/缺省，
  // 不能凭空补 []，否则历史 pulledIds 会被墓碑扫描当成“从未进过笔记的幽灵 id”全部放回重拉
  if (Array.isArray(s.inNoteIds)) next.inNoteIds = pruneIdList(s.inNoteIds);
  await chrome.storage.local.set({ [STATE_KEY]: next });
  return next;
}

// v0.5.x 旧消息面板键清理已下线（键早已清完）；保留空壳兼容 main/settings 的既有 import，
// 调用方清理后可整函数删除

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
  try {
    return await fetchRepoFileTextInner(auth, path);
  } catch (e) {
    // 异常归一并带文件名：base64 损坏/atob 抛错/路径是目录时，报错要能定位到哪个文件
    if (e && e.kind) throw apiError(msgOf(e) + '（文件：' + path + '）', e.kind, e.status || 0, !!e.retryable);
    throw apiError('读取消息文件失败：' + msgOf(e) + '（文件：' + path + '）', 'format');
  }
}

async function fetchRepoFileTextInner(auth, path) {
  const apiPath = '/repos/' + encodeURIComponent(auth.owner) + '/' + encodeURIComponent(auth.repo)
    + '/contents/' + path.split('/').map((s) => encodeURIComponent(s)).join('/')
    + '?ref=' + encodeURIComponent(auth.branch);
  const first = await ghGet(apiPath, auth.token, false);
  if (first.notFound) return null;
  const d = first.data;
  if (Array.isArray(d)) throw apiError('路径是目录不是文件', 'format');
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
  for (const value of [raw.ts, raw.created_at]) {
    // epoch 数字（秒或毫秒）也认：<1e12 按秒、否则按毫秒
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      const t = value < 1e12 ? value * 1000 : value;
      return { tsMillis: t, tsText: formatMessageTime(t) };
    }
    const v = str(value).trim();
    if (!v) continue;
    const m = PUSH_TIME_RE.exec(v);
    if (m) {
      const second = m[6] == null ? '00' : m[6];
      const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
      const validDate = dt.getUTCFullYear() === Number(m[1]) && dt.getUTCMonth() === Number(m[2]) - 1
        && dt.getUTCDate() === Number(m[3]) && Number(m[4]) <= 23 && Number(m[5]) <= 59 && Number(second) <= 59;
      if (!validDate) continue;
      // 无时区后缀按 +08:00 口径补齐再解析，避免本机时区漂移
      const iso = m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + ':' + second
        + (m[7] ? m[7].toUpperCase().replace(/([+-]\d{2})(\d{2})$/, '$1:$2') : '+08:00');
      const t = Date.parse(iso);
      if (!Number.isFinite(t)) continue;
      // +08:00 保持原样字面时间；其他时区换算成上海时间展示
      const tsText = (!m[7] || m[7] === '+08:00' || m[7] === '+0800')
        ? m[1] + '-' + m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5] + ':' + second
        : formatMessageTime(t);
      return { tsMillis: t, tsText };
    }
    const t = Date.parse(v);
    if (Number.isFinite(t)) return { tsMillis: t, tsText: formatMessageTime(t) };
  }
  return { tsMillis: 0, tsText: '' };
}

const MAX_SUPERSEDES = 20;

function parseSupersedes(raw) {
  // 推送端 FORMAT v1.2：supersedes 是「本条更正了哪些旧消息 id」的数组。
  // 非数组（字符串/对象/缺失）一律视为空；非法 id 剔除、去重、上限 20。
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const x of raw) {
    if (typeof x !== 'string' || !ID_RE.test(x)) continue;
    if (!out.includes(x)) out.push(x);
    if (out.length >= MAX_SUPERSEDES) break;
  }
  return out;
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = str(raw.id);
  if (!id || !ID_RE.test(id)) return null;
  // 标题/site/category 清洗：换行会把块拆成多行破坏解析，【】会截断前缀段
  const cleanHead = (v) => str(v).replace(/[\r\n]+/g, ' ').replace(/【/g, '[').replace(/】/g, ']').replace(/\s+/g, ' ').trim();
  // 标题保留前导【类别】前缀段（分类靠它），其余位置的【】清洗防截断前缀解析
  const rawTitle = str(raw.title).replace(/[\r\n]+/g, ' ').trim();
  const prefixMatch = /^((?:【[^】]*】\s*){1,4})/.exec(rawTitle);
  const title = (prefixMatch
    ? prefixMatch[1].trim() + cleanHead(rawTitle.slice(prefixMatch[1].length))
    : cleanHead(rawTitle)) || id;
  const urlRaw = str(raw.url).trim();
  const push = parsePushTime(raw);
  const exp = Date.parse(str(raw.expires_at));
  const parts = [cleanHead(raw.site).replace(/[·・•]/g, ' '), cleanHead(raw.category)];
  if (str(raw.priority).trim().toLowerCase() === 'high') parts.push('🔥');
  return {
    id,
    // 过期状态不在拉取时冻结进标题（旧版写死「（已过期）」后永不更新，
    // 未过期时也不显示剩余时间）：只保留机器可读 expiresAt 落进块内
    // 「⏰ 截止：…」行，渲染时按当前时间动态算徽标
    headText: '【' + (parts.filter(Boolean).join(' · ') || '消息') + '】' + title,
    expiresAt: Number.isFinite(exp) && exp > 0 ? exp : 0,
    body: str(raw.body),
    url: /^https?:\/\//i.test(urlRaw) ? urlRaw : '',
    tags: [...new Set((Array.isArray(raw.tags) ? raw.tags.map(str)
      : typeof raw.tags === 'string' ? raw.tags.split(/[,，、;；/|\s]+/) : [])
      .map((t) => t.trim()).filter((t) => t && !/^\d+$/.test(t)))].slice(0, 20),
    supersedes: parseSupersedes(raw.supersedes),
    tsMillis: push.tsMillis,
    tsText: push.tsText,
  };
}

// 只读拉取：从上次拉取当天逐日补到今天（默认今天 + 昨天，最长 7 天），并合并对应周文件
// 同日条目（day 可能不完整，id 去重兜底）。更正条目 supersedes 的旧消息不再返回。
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
    deletedIds: pruneIdList(state.deletedIds, 180, 5000),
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
  const today = shanghaiDateKey();
  const todayDate = parseDateKey(today);
  const minStart = shiftDateKey(today, -(MAX_CATCHUP_DAYS - 1));
  // v0.7.5（走查第 12/13 条）：旧版只拉「今天 + 昨天」两个日文件——浏览器几天没开时，
  // 中间那几天的消息永远不在拉取窗口里（事后也不会补，因为窗口只看今天）。改为从
  // 上次成功拉取当天起逐日补到今天，上限 MAX_CATCHUP_DAYS 天；超出上限时只补最近
  // MAX_CATCHUP_DAYS 天并在 warnings 里明确提示需要手动处理更早的消息。
  let startKey = shiftDateKey(today, -1);
  let catchUp = { days: 2, truncated: false, firstPull: !(state.lastPullAt > 0) };
  if (state.lastPullAt > 0) {
    const lpDate = parseDateKey(shanghaiDateKey(new Date(state.lastPullAt)));
    if (lpDate && todayDate) {
      if (lpDate.getTime() < parseDateKey(minStart).getTime()) {
        startKey = minStart;
        catchUp.truncated = true;
      } else if (lpDate.getTime() < todayDate.getTime()) {
        startKey = shanghaiDateKey(lpDate);
      }
      // v0.7.6：lastPullAt 是今天（或时钟异常落在未来）时窗口下限仍保留昨天。
      // v0.7.5 这里把 startKey 收缩到今天：上午拉过一次后，推送端再往昨天
      // 日文件回填一条（更正/补录），下午拉取窗口只有今天、周文件里的昨天
      // 条目也被日期过滤，明天窗口从今天起——这条消息永久漏掉。
      // 恒含今昨两天是旧版就有的下限，补拉只应在此基础上向前扩、不能向后缩。
    }
  }
  const dates = [];
  for (let k = startKey; dates.length <= MAX_CATCHUP_DAYS; k = shiftDateKey(k, 1)) {
    dates.push(k);
    if (k === today) break;
  }
  if (!dates.includes(today)) dates.push(today);
  catchUp.days = dates.length;
  const weeks = [...new Set(dates.map(isoWeekKeyOfDateKey).filter(Boolean))];

  const groups = [];
  let foundFiles = 0;
  try {
    for (const dateKey of dates) {
      const path = DIR + dateKey + '.json';
      const text = await fetchRepoFileText(auth, path);
      if (text != null) { groups.push({ raws: parseMessageArray(text, path), filterDate: false }); foundFiles++; }
    }
    for (const weekKey of weeks) {
      const path = DIR + weekKey + '.json';
      const text = await fetchRepoFileText(auth, path);
      if (text != null) { groups.push({ raws: parseMessageArray(text, path), filterDate: true }); foundFiles++; }
    }
  } catch (e) {
    return { ok: false, configured: true, kind: (e && e.kind) || 'api', reason: humanError(e), state };
  }
  // 日文件与周文件全部 404 ≠「没有新消息」：可能是消息仓库/分支填错、默认分支不对，
  // 或推送端尚未发布。旧版这里返回 ok=true、0 条，界面如实报「没有新消息」，
  // 用户永远发现不了配错（v0.7.5，走查第 12/13 条）——明确按失败返回。
  if (!foundFiles) {
    return {
      ok: false, configured: true, kind: 'nofiles', state, dates, weeks, catchUp,
      reason: '未找到任何消息文件（messages/ 下 ' + dates[0] + ' 至 ' + dates[dates.length - 1]
        + ' 的日文件与周文件均为 404）：请到设置页确认消息仓库/分支正确，或等待推送端发布',
    };
  }

  const wanted = new Set(dates);
  const parsed = [];
  const superseded = new Set();
  // 无效条目按 id/内容去重计数：同一条同时在日文件与周文件只算一条
  const invalidKeys = new Set();
  for (const g of groups) {
    for (const raw of g.raws) {
      const item = normalizeItem(raw);
      if (!item) {
        const k = raw && typeof raw.id === 'string' && raw.id ? 'id:' + raw.id
          : 'raw:' + JSON.stringify(raw).slice(0, 200);
        invalidKeys.add(k);
        continue;
      }
      // supersedes 先于日期过滤收集：更正条目日期与旧条目不同是常态，
      // 只出现在周文件且不在补拉窗口时也不能让旧消息复活
      for (const sid of item.supersedes) superseded.add(sid);
      if (g.filterDate) {
        const key = item.tsMillis > 0 ? shanghaiDateKey(new Date(item.tsMillis)) : '';
        if (!wanted.has(key)) continue;
      }
      parsed.push(item);
    }
  }
  const skippedInvalid = invalidKeys.size;
  const known = new Set([...state.pulledIds, ...state.deletedIds]);
  const seen = new Set();
  const items = [];
  // 同 id 日/周版本不一致取 ts 较新版；同 ts 取后到版——groups 顺序日文件在前、
  // 周文件在后，同 ts 时周文件是后修正版应胜出（与 FORMAT 契约「同 id 取较新」一致）
  const bestById = new Map();
  for (const item of parsed) {
    const prev = bestById.get(item.id);
    if (!prev || item.tsMillis >= prev.tsMillis) bestById.set(item.id, item);
  }
  const deduped = [...bestById.values()];
  // 按 id 去重计数：同一旧条目同时出现在日文件与周文件时只算一条
  const skippedSupersededIds = new Set();
  for (const item of deduped) {
    if (superseded.has(item.id)) { skippedSupersededIds.add(item.id); continue; }
    if (known.has(item.id) || seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(item);
  }
  const skippedSuperseded = skippedSupersededIds.size;
  items.sort((a, b) => a.tsMillis - b.tsMillis || a.id.localeCompare(b.id));
  const warnings = [];
  if (skippedInvalid) warnings.push('跳过 ' + skippedInvalid + ' 条无效条目');
  if (catchUp.firstPull) {
    warnings.push('首次拉取仅补最近 2 天消息，更早的历史消息不会自动补拉');
  }
  if (catchUp.truncated) {
    warnings.push('距上次拉取超过 ' + MAX_CATCHUP_DAYS + ' 天，仅按日期补拉最近 ' + MAX_CATCHUP_DAYS
      + ' 天，更早的消息请手动处理');
  }
  if (skippedSuperseded) warnings.push('跳过 ' + skippedSuperseded + ' 条已被更正替代的旧消息');
  return {
    ok: true, configured: true, state, items, skippedInvalid, skippedSuperseded,
    supersededIds: [...superseded], dates, weeks, catchUp, warnings,
  };
}

// ===== 笔记 HTML 纯函数（块拼装 / 墓碑）=====

// 上海时区（与 shanghaiDateKey 同口径）的 YYYY-MM-DD HH:mm:ss；无效/0 返回空串。
// 写成独立行，严格匹配 ^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$，便于折叠列表解析且不与「【」标题冲突。
export function formatMessageTime(tsMillis) {
  const t = Number(tsMillis);
  if (!Number.isFinite(t) || t <= 0) return '';
  const p = shanghaiParts(new Date(t));
  if (!p) return '';
  return p.year + '-' + p.month + '-' + p.day + ' ' + p.hour + ':' + p.minute + ':' + p.second;
}

export function buildMessageBlockHtml(item) {
  const lines = [];
  // 优先使用推送端 ts/created_at 的原样时间（含秒），无规范格式时回退本地格式化。
  const timeText = (item && item.tsText) || formatMessageTime(item && item.tsMillis);
  if (timeText) lines.push(timeText);
  lines.push(escapeHtml(item.headText));
  for (const ln of String(item.body || '').replace(/\r\n?/g, '\n').split('\n')) {
    if (!ln.trim()) continue;
    // 正文行若长得像块尾元数据（截止/原帖/标签/更正），加零宽前缀隔离，
    // 否则解析时被误认成真元数据，正文行丢失/链接被改（往返不一致）
    const metaLike = /^(?:⏰\s*)?(?:截止|到期|有效期至|有效期|过期时间|原帖|标签|⚠️\s*更正旧消息)[：:]/.test(ln.trim());
    lines.push(escapeHtml((metaLike ? '\u200b' : '') + ln));
  }
  if (item.expiresAt > 0) lines.push('⏰ 截止：' + formatMessageTime(item.expiresAt));
  if (item.url && /^https?:\/\//i.test(item.url)) lines.push('原帖：' + escapeHtml(item.url));
  // 更正条目标出来源旧消息（v0.7.5，走查第 14 条）：与被更正的旧块互相印证
  if (Array.isArray(item.supersedes) && item.supersedes.length) {
    lines.push('⚠️ 更正旧消息：' + escapeHtml(item.supersedes.join('、')));
  }
  if (item.tags && item.tags.length) lines.push('标签：' + escapeHtml(item.tags.join('、')));
  const safeId = ID_RE.test(String(item.id || '')) ? item.id : String(item.id || '').replace(/[^A-Za-z0-9_.-]/g, '_');
  return '<div><!-- msg:' + safeId + ' --><br>' + lines.join('<br>') + '</div>';
}

// 给已被更正的旧消息块打行内标记（v0.7.5，走查第 14 条）：只在标记行后紧跟插入
// 「⚠️已被更正」，不删改用户内容（可能被用户编辑过）；已标过的跳过（幂等）。
// 返回 { html, marked: 本次新标记的 id 数组 }。
export function markSupersededInHtml(html, ids) {
  const s = String(html == null ? '' : html);
  const list = [...new Set((Array.isArray(ids) ? ids : [ids])
    .filter((x) => typeof x === 'string' && ID_RE.test(x)))];
  const marked = [];
  let out = s;
  for (const id of list) {
    const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('(<div>\\s*<!--\\s*msg:' + esc + '\\s*-->)(<br>⚠️已被更正)?');
    const m = re.exec(out);
    if (!m || m[2]) continue;
    out = out.replace(re, '$1<br>⚠️已被更正');
    marked.push(id);
  }
  return { html: out, marked };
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
  // 墓碑 id（用户删除 / 被更正替代）不进快照：旧块可能还留在笔记 HTML 里，
  // 但它已不是「待墓碑扫描跟踪的活消息」，与 scanTombstones 的口径保持一致
  const dead = new Set(strArray(state && state.deletedIds));
  return strArray([...prev, ...extractMarkerIds(html)]).filter((id) => !dead.has(id));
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
  // inNoteIds 里确认出现过、现在消失但不在 pulledIds 的 id（状态丢失靠标记入库/
  // 备份恢复后手动删块）同样入墓碑，否则下次拉取窗口内会复活
  if (!legacy) {
    for (const id of seenBefore) {
      if (!present.has(id) && !moved.includes(id)) moved.push(id);
    }
  }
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
