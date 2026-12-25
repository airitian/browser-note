// GitHub 消息面板（2026-12-25）：独立仓库当消息总线，可发可收、可编辑、可删除。
//
// 存储形态：**一周一个 JSON 文件** messages/<ISO年>-W<周>.json，内容
// { week, updatedAt, items: [{ id, text, createdAt, updatedAt, author }] }。
// 用户 2026-12-25 明确要求「不要每条消息一个文件」——周文件把 API 往返从
// N 次降到 N/7 次，代价是编辑/删除变成「整份覆盖写」，因此必须配合：
//   · 写前总是重读远端最新周文件（不拿本地缓存当真相）；
//   · PATCH ref 冲突（409/422）基于最新 HEAD 重组重试一次；
//   · 条目带 updatedAt，后写赢（LWW），同一条被两台设备同时编辑时后者覆盖前者。
//
// 设计约束（改动前务必读完）：
//  1) 令牌复用 GitHub 备份的 fine-grained PAT（githubBackup.token），仓库独立
//     配置（githubMessages = { owner, repo, branch }，绝不含令牌）。若 PAT 未
//     授权消息仓库表现为 403，文案必须直指这一点，而不是笼统的「网络失败」。
//  2) 一律独立 storage key（githubMessages / githubMessagesStatus /
//     githubMessagesCache / githubMessagesSeenAt），绝不并入 settings——
//     设置页 saveSettings 是固定五字段整体覆盖，并入即被擦掉（与
//     github-backup.js 设计约束 2 同款，历史踩过）。
//  3) 缓存与游标全部落 storage，不靠模块内存：页面与 SW 各持一份模块实例，
//     内存态跨上下文不可见；SW 被回收后内存里的「已拉取」记录会丢。
//  4) **跟随远端删除**：这是与备份链路刻意相反的语义（备份「不做删除同步」）。
//     用户要求周文件与单条消息都能删，所以拉取时远端不存在的周文件会从本地
//     缓存移除；单条删除则体现为该周 items 里少一条。
//  5) 写操作共用一条串行队列（writeChain），不是单飞守卫：单飞会让并发的
//     第二个请求复用第一个的在途 Promise，结果是「发了两条，仓库里只有一条」。
//  6) 消息内容与作者名都是不可信远端数据，页面侧一律 textContent 渲染。
import { getGithubBackupConfig, ghFetch } from './github-backup.js';

const CONFIG_KEY = 'githubMessages';
const STATUS_KEY = 'githubMessagesStatus';
const CACHE_KEY = 'githubMessagesCache';
const SEEN_KEY = 'githubMessagesSeenAt';

const DIR = 'messages/';
const WEEK_FILE_RE = /^messages\/(\d{4}-W\d{2})\.json$/;
const MAX_TEXT = 2000;      // 单条消息字符上限：超出直接拒绝，不静默截断
const MAX_WEEKS = 52;       // 本地缓存最多保留 52 周（超出丢弃最旧周，下次拉取会重拉）
const MAX_VIEW = 100;       // 面板最多展示最新 100 条（跨周合并后）
const BLOB_CONCURRENCY = 4;
const dec = new TextDecoder('utf-8');

let writeChain = Promise.resolve();

// ===== 配置 =====

export async function getMessagesConfig() {
  const r = await chrome.storage.local.get(CONFIG_KEY);
  const c = r[CONFIG_KEY] || {};
  return {
    owner: typeof c.owner === 'string' ? c.owner.trim() : '',
    repo: typeof c.repo === 'string' ? c.repo.trim() : '',
    branch: typeof c.branch === 'string' && c.branch.trim() ? c.branch.trim() : 'main',
  };
}

const repoKeyOf = (cfg) => cfg.owner + '/' + cfg.repo + '#' + cfg.branch;

// 换仓库即清缓存与未读戳：旧仓库的消息留在面板里会让人误以为是新仓库的。
// 只清消息相关键，不碰 notes / settings / githubBackup。
export async function saveMessagesConfig(patch = {}) {
  const old = await getMessagesConfig();
  const next = {
    owner: typeof patch.owner === 'string' ? patch.owner.trim() : old.owner,
    repo: typeof patch.repo === 'string' ? patch.repo.trim() : old.repo,
    branch: typeof patch.branch === 'string' && patch.branch.trim() ? patch.branch.trim() : old.branch,
  };
  if (repoKeyOf(next) !== repoKeyOf(old)) {
    await chrome.storage.local.remove([CACHE_KEY, SEEN_KEY]);
  }
  await chrome.storage.local.set({ [CONFIG_KEY]: next });
  return next;
}

function msgError(message, kind = '', status = 0) {
  const e = new Error(message);
  e.kind = kind;
  e.status = status;
  return e;
}

// 设备标识：与写入时的 author 完全同源，面板据此判断「这条是我发的」。
// 抽成共用函数，避免两处各写一份导致兜底口径漂移。
function authorOf(backup) {
  return backup.deviceName || (backup.deviceId ? backup.deviceId.slice(0, 8) : '未知设备');
}

export async function currentAuthor() {
  try {
    return authorOf(await getGithubBackupConfig());
  } catch (_) {
    return '未知设备';
  }
}

// 解析真正可用的鉴权上下文：令牌来自备份配置，仓库来自消息配置。
// owner 留空时回落备份仓库的 owner（同账号下少填一个字段）。
async function resolveAuth() {
  const [backup, cfg] = await Promise.all([getGithubBackupConfig(), getMessagesConfig()]);
  const owner = cfg.owner || backup.owner || '';
  if (!backup.token || !owner || !cfg.repo) return null;
  return {
    token: backup.token,
    owner,
    repo: cfg.repo,
    branch: cfg.branch || 'main',
    author: authorOf(backup),
  };
}

function humanError(e) {
  const kind = e && e.kind;
  if (kind === 'auth') {
    return '令牌失效或未授权该仓库（401/403）：请确认 fine-grained PAT 已勾选消息仓库的 Contents 读写';
  }
  if (kind === 'notfound') return e.message || '消息仓库不存在或令牌无权访问（404）';
  if (kind === 'network') return e.message;
  return 'GitHub 消息操作失败：' + ((e && e.message) || e);
}

const repoPath = (auth) => '/repos/' + encodeURIComponent(auth.owner) + '/' + encodeURIComponent(auth.repo);

// 设置页保存前校验：仓库必须可访问。公开仓库不拒绝（消息内容由用户自担），
// 但要把是否私有回给设置页，让它给出明确警告而不是静默保存。
export async function validateMessagesRepo(token, owner, repo) {
  const data = await ghFetch(repoPath({ owner, repo }), { token, owner, repo });
  if (!data || typeof data !== 'object' || !data.full_name) {
    throw msgError('仓库不存在或令牌无权访问', 'notfound', 404);
  }
  return {
    fullName: data.full_name,
    private: data.private === true,
    defaultBranch: typeof data.default_branch === 'string' && data.default_branch ? data.default_branch : 'main',
  };
}

// ===== 周划分（本地时区 ISO 8601 周）=====

// 用户 2026-12-25 明确选择「本地时区 ISO 周」：符合直觉，代价是时区不同的
// 两台设备可能把同一周写进两个文件（各自都能正常读写，不会互相破坏）。
export function isoWeekKey(ts = Date.now()) {
  const d = new Date(ts);
  // 用本地年月日构造 UTC 零点，再按 ISO 8601 规则算周（周一为一周之始，
  // 周年由「包含该周周四」的那一年决定）
  const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - dayNum + 3);
  const isoYear = date.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(isoYear, 0, 4));
  const firstDayNum = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDayNum + 3);
  const week = 1 + Math.round((date - firstThursday) / 604800000);
  return isoYear + '-W' + String(week).padStart(2, '0');
}

const weekPath = (week) => DIR + week + '.json';
const isWeekName = (w) => /^\d{4}-W\d{2}$/.test(String(w || ''));

// ===== 本地缓存 / 状态 / 未读 =====

function isValidItem(it) {
  return !!it && typeof it === 'object'
    && typeof it.text === 'string' && it.text.length > 0
    && typeof it.id === 'string' && it.id.length > 0
    && typeof it.path === 'string' && it.path.length > 0
    && Number.isFinite(it.createdAt) && it.createdAt > 0
    && typeof it.week === 'string' && isWeekName(it.week);
}

export async function readMessagesCache() {
  const r = await chrome.storage.local.get(CACHE_KEY);
  const c = r[CACHE_KEY];
  const weeks = {};
  if (c && typeof c === 'object' && c.weeks && typeof c.weeks === 'object') {
    for (const [week, w] of Object.entries(c.weeks)) {
      if (!isWeekName(week) || !w || typeof w !== 'object') continue;
      const items = Array.isArray(w.items) ? w.items.filter(isValidItem) : [];
      weeks[week] = { sha: typeof w.sha === 'string' ? w.sha : '', items };
    }
  }
  return { repoKey: c && typeof c.repoKey === 'string' ? c.repoKey : '', weeks };
}

async function writeMessagesCache(cache) {
  await chrome.storage.local.set({ [CACHE_KEY]: cache });
}

// 跨周合并成面板视图：按创建时间倒序（最新在上），最多 MAX_VIEW 条。
export function flattenWeeks(weeks) {
  const all = [];
  for (const w of Object.values(weeks || {})) {
    if (!w || !Array.isArray(w.items)) continue;
    for (const it of w.items) if (isValidItem(it)) all.push(it);
  }
  all.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
  return all.slice(0, MAX_VIEW);
}

function trimWeeks(weeks) {
  const keys = Object.keys(weeks);
  if (keys.length <= MAX_WEEKS) return weeks;
  // 周名形如 2026-W52：字典序即时间序，保留最新的一批
  const keep = keys.sort().slice(keys.length - MAX_WEEKS);
  const out = {};
  for (const k of keep) out[k] = weeks[k];
  return out;
}

export async function readMessagesStatus() {
  const r = await chrome.storage.local.get(STATUS_KEY);
  return r[STATUS_KEY] || null;
}

async function writeStatus(status) {
  try {
    await chrome.storage.local.set({ [STATUS_KEY]: status });
  } catch (e) {
    // 留痕失败绝不反过来阻断消息主流程（与 github-backup.js writeStatus 同口径）
    console.warn('[browser-note] 消息状态写入失败：' + ((e && e.message) || e));
  }
}

export async function readMessagesSeenAt() {
  const r = await chrome.storage.local.get(SEEN_KEY);
  return Number(r[SEEN_KEY]) || 0;
}

export async function markMessagesSeen(at = Date.now()) {
  await chrome.storage.local.set({ [SEEN_KEY]: at });
}

export function countUnread(items, seenAt) {
  if (!Array.isArray(items)) return 0;
  let n = 0;
  for (const it of items) if (isValidItem(it) && it.createdAt > (seenAt || 0)) n++;
  return n;
}

// ===== 远端读取 =====

function decodeBlob(blob) {
  if (!blob || typeof blob.content !== 'string') return '';
  if (blob.encoding === 'base64') {
    const bin = atob(blob.content.replace(/\s+/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return dec.decode(bytes);
  }
  return blob.content;
}

// 单条规范化：字段缺失/非法返回 null（调用方计数为 failed），绝不让一条脏数据
// 把整周拖垮。createdAt 缺失就丢弃（周文件没有文件名可兜底）。
function normalizeItem(raw, week, idx) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = typeof raw.text === 'string' ? raw.text.slice(0, MAX_TEXT) : '';
  if (!text.trim()) return null;
  const createdAt = Number(raw.createdAt);
  if (!Number.isFinite(createdAt) || createdAt <= 0) return null;
  const updatedAt = Number(raw.updatedAt);
  const author = typeof raw.author === 'string' && raw.author.trim()
    ? raw.author.trim().slice(0, 40) : '未知设备';
  const id = typeof raw.id === 'string' && raw.id
    ? raw.id.slice(0, 80) : 'm_' + createdAt.toString(36) + '_' + idx;
  return {
    id,
    text,
    createdAt,
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : createdAt,
    author,
    week,
    path: weekPath(week),
  };
}

// 兼容两种写法：{ week, items: [...] }（本扩展写入）与裸数组（外部手写）。
function parseWeekFile(text, week) {
  let o;
  try { o = JSON.parse(text); } catch (_) { return { items: [], failed: 1 }; }
  const arr = Array.isArray(o) ? o
    : (o && typeof o === 'object' && Array.isArray(o.items) ? o.items : null);
  if (!arr) return { items: [], failed: 1 };
  let failed = 0;
  const items = [];
  arr.forEach((raw, idx) => {
    const it = normalizeItem(raw, week, idx);
    if (it) items.push(it); else failed++;
  });
  return { items, failed };
}

// 写前固定键序 + 文件内按 createdAt 升序：同一内容永远得到同一份 JSON，
// 人工排查与 diff 都更省事。
function serializeWeek(week, items) {
  const sorted = [...items].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  return JSON.stringify({
    week,
    updatedAt: Date.now(),
    items: sorted.map((it) => ({
      id: it.id, text: it.text, createdAt: it.createdAt, updatedAt: it.updatedAt, author: it.author,
    })),
  }, null, 2) + '\n';
}

// 读 HEAD：返回 { headSha, treeSha }；分支不存在时返回 null。
// 关键：ref 404 有两种成因——「仓库里还没有这个分支/空仓库」与「仓库填错或
// 令牌无权限」。必须再打一次 /repos/{owner}/{repo} 区分，否则后者会被伪装成
// 「暂无消息」，用户永远看不到错误线索。
async function readHead(auth) {
  let ref;
  try {
    ref = await ghFetch(repoPath(auth) + '/git/ref/heads/' + encodeURIComponent(auth.branch), auth);
  } catch (e) {
    if (!e || e.status !== 404) throw e;
    await ghFetch(repoPath(auth), auth); // 仓库不可达会在这里抛出真实错误
    return null;
  }
  if (!ref || !ref.object || !ref.object.sha) return null;
  const commit = await ghFetch(repoPath(auth) + '/git/commits/' + ref.object.sha, auth);
  if (!commit || !commit.tree || !commit.tree.sha) return null;
  return { headSha: ref.object.sha, treeSha: commit.tree.sha };
}

async function listWeekEntries(auth, head) {
  if (!head) return [];
  const tree = await ghFetch(repoPath(auth) + '/git/trees/' + head.treeSha + '?recursive=1', auth);
  const entries = tree && Array.isArray(tree.tree) ? tree.tree : [];
  const out = [];
  for (const e of entries) {
    if (!e || e.type !== 'blob' || typeof e.path !== 'string') continue;
    const m = WEEK_FILE_RE.exec(e.path);
    if (m) out.push({ week: m[1], path: e.path, sha: e.sha });
  }
  return out;
}

async function fetchWeekFile(auth, entry) {
  const blob = await ghFetch(repoPath(auth) + '/git/blobs/' + entry.sha, auth);
  return parseWeekFile(decodeBlob(blob), entry.week);
}

// 拉取：ref → tree(recursive) → 只重拉 sha 变了的周文件 → 跟随远端删除 → 写缓存。
// 失败时返回旧缓存（面板仍可展示已拉到的消息），并把原因写进状态留痕。
export async function pullMessages() {
  const at = Date.now();
  const cache = await readMessagesCache();
  const oldView = flattenWeeks(cache.weeks);
  let auth;
  try {
    auth = await resolveAuth();
  } catch (e) {
    const reason = humanError(e);
    await writeStatus({ at, ok: false, action: 'pull', reason });
    return { ok: false, items: oldView, reason, at };
  }
  if (!auth) {
    const reason = '未配置消息仓库：请在设置页填写消息仓库（令牌复用 GitHub 备份的 PAT）';
    await writeStatus({ at, ok: false, action: 'pull', reason });
    return { ok: false, items: oldView, reason, at, notConfigured: true };
  }

  try {
    const head = await readHead(auth);
    const entries = await listWeekEntries(auth, head);
    const next = {};
    const todo = [];
    for (const e of entries) {
      const local = cache.weeks[e.week];
      if (local && local.sha === e.sha) next[e.week] = { sha: e.sha, items: local.items };
      else todo.push(e);
    }
    let failed = 0;
    let cursor = 0;
    async function worker() {
      for (;;) {
        const i = cursor++;
        if (i >= todo.length) return;
        const e = todo[i];
        try {
          const parsed = await fetchWeekFile(auth, e);
          next[e.week] = { sha: e.sha, items: parsed.items };
          failed += parsed.failed;
        } catch (_) { failed++; } // 单周失败不中断整批
      }
    }
    await Promise.all(Array.from({ length: Math.min(BLOB_CONCURRENCY, todo.length) }, worker));

    const weeks = trimWeeks(next);
    await writeMessagesCache({ repoKey: repoKeyOf(auth), weeks });
    const items = flattenWeeks(weeks);
    const reason = failed
      ? `已同步 ${items.length} 条；${failed} 条因格式非法或读取失败被跳过`
      : head ? `已同步 ${items.length} 条（${Object.keys(weeks).length} 个周文件）`
        : '仓库中还没有消息（分支不存在或为空仓库）';
    await writeStatus({ at, ok: true, action: 'pull', total: items.length, fetched: todo.length, failed, reason });
    return { ok: true, items, weeks: Object.keys(weeks).sort().reverse(), fetched: todo.length, failed, at, reason };
  } catch (e) {
    const reason = humanError(e);
    await writeStatus({ at, ok: false, action: 'pull', total: oldView.length, reason });
    return { ok: false, items: oldView, reason, at };
  }
}

// ===== 远端写入（发送 / 编辑 / 删除单条 / 删除整周）=====

function rand6() {
  return Math.random().toString(36).slice(2, 8);
}

// 串行队列（见文件头约束 5）：所有写操作排同一条链，绝不共享 in-flight。
function enqueueWrite(fn) {
  const run = writeChain.then(fn, fn);
  writeChain = run.then(() => {}, () => {});
  return run;
}

// 提交一次周文件变更。mutate(当前远端 items) 返回新 items；返回 null 表示删除该
// 周文件（tree 里发 sha: null）。冲突（409/422）基于最新 HEAD 重组重试一次。
async function commitWeekChange(auth, week, mutate, commitMessage) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const head = await readHead(auth);
    let currentItems = [];
    let currentSha = '';
    if (head) {
      const entries = await listWeekEntries(auth, head);
      const e = entries.find((x) => x.week === week);
      if (e) {
        currentSha = e.sha;
        currentItems = (await fetchWeekFile(auth, e)).items;
      }
    }
    const next = mutate(currentItems, auth);
    const entry = { path: weekPath(week), mode: '100644', type: 'blob' };
    let blobSha = '';
    if (next === null) {
      if (!currentSha) throw msgError('该周文件已不存在（可能已被其他设备删除）', 'notfound', 404);
      entry.sha = null; // Git Data 的删除语义：base_tree + sha:null 即移除该路径
    } else {
      const blob = await ghFetch(repoPath(auth) + '/git/blobs', auth, {
        method: 'POST', body: { content: serializeWeek(week, next), encoding: 'utf-8' },
      });
      if (!blob || !blob.sha) throw msgError('创建 blob 失败', 'api', 0);
      blobSha = blob.sha;
      entry.sha = blob.sha;
    }
    const treeBody = head ? { base_tree: head.treeSha, tree: [entry] } : { tree: [entry] };
    const tree = await ghFetch(repoPath(auth) + '/git/trees', auth, { method: 'POST', body: treeBody });
    if (!tree || !tree.sha) throw msgError('创建 tree 失败', 'api', 0);
    const commit = await ghFetch(repoPath(auth) + '/git/commits', auth, {
      method: 'POST',
      body: { message: commitMessage, tree: tree.sha, parents: head ? [head.headSha] : [] },
    });
    if (!commit || !commit.sha) throw msgError('创建 commit 失败', 'api', 0);
    try {
      if (head) {
        await ghFetch(repoPath(auth) + '/git/refs/heads/' + encodeURIComponent(auth.branch), auth, {
          method: 'PATCH', body: { sha: commit.sha, force: false },
        });
      } else {
        // 空仓库/无分支：Git Data 不接受指向不存在 commit 的 ref，
        // 所以上面创建的是无 parent 的初始提交，这里才建 ref。
        await ghFetch(repoPath(auth) + '/git/refs', auth, {
          method: 'POST', body: { ref: 'refs/heads/' + auth.branch, sha: commit.sha },
        });
      }
    } catch (e) {
      const conflict = e && (e.status === 409 || e.status === 422);
      if (conflict && attempt === 0) continue;
      throw e;
    }
    return { items: next, removed: next === null, blobSha, commitSha: commit.sha };
  }
  throw msgError('仓库引用更新冲突，重试一次后仍失败', 'conflict', 409);
}

// 写成功后同步本地缓存：整周删除就摘掉该周，否则覆盖该周的 sha 与 items。
async function syncCacheAfterWrite(auth, week, result) {
  const cache = await readMessagesCache();
  const weeks = { ...cache.weeks };
  if (result.removed) delete weeks[week];
  else weeks[week] = { sha: result.blobSha, items: result.items };
  const trimmed = trimWeeks(weeks);
  await writeMessagesCache({ repoKey: repoKeyOf(auth), weeks: trimmed });
  return trimmed;
}

async function runWrite(action, week, mutate, okReason) {
  const at = Date.now();
  let auth;
  try {
    auth = await resolveAuth();
  } catch (e) {
    const reason = humanError(e);
    await writeStatus({ at, ok: false, action, reason });
    return { ok: false, reason, at };
  }
  if (!auth) {
    const reason = '未配置消息仓库：请在设置页填写消息仓库（令牌复用 GitHub 备份的 PAT）';
    await writeStatus({ at, ok: false, action, reason });
    return { ok: false, reason, at, notConfigured: true };
  }
  try {
    const result = await commitWeekChange(auth, week, mutate, `${action}: ${week} · ${auth.author}`);
    const weeks = await syncCacheAfterWrite(auth, week, result);
    const items = flattenWeeks(weeks);
    const reason = okReason(result);
    await writeStatus({ at, ok: true, action, total: items.length, reason });
    return { ok: true, items, weeks: Object.keys(weeks).sort().reverse(), reason, at, removed: result.removed };
  } catch (e) {
    const reason = humanError(e);
    await writeStatus({ at, ok: false, action, reason });
    return { ok: false, reason, at };
  }
}

function validateText(rawText) {
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text) return { error: '消息内容不能为空' };
  if (text.length > MAX_TEXT) return { error: `消息过长：${text.length} 字符，上限 ${MAX_TEXT}` };
  return { text };
}

// 发送：追加到「消息创建时刻所属周」的周文件。跨周边界发送会落到新周文件，
// 这是周文件模型的固有行为（不会把旧周文件改坏）。
export function pushMessage(rawText) {
  return enqueueWrite(async () => {
    const v = validateText(rawText);
    if (v.error) {
      const at = Date.now();
      await writeStatus({ at, ok: false, action: 'send', reason: v.error });
      return { ok: false, reason: v.error, at };
    }
    const createdAt = Date.now();
    const week = isoWeekKey(createdAt);
    const item = {
      id: 'm_' + createdAt.toString(36) + rand6(),
      text: v.text,
      createdAt,
      updatedAt: createdAt,
      author: '',
      week,
      path: weekPath(week),
    };
    return runWrite('send', week, (items, auth) => [...items, { ...item, author: auth.author }],
      (r) => '发送成功，提交 ' + r.commitSha.slice(0, 7));
  });
}

export function editMessage(week, id, rawText) {
  return enqueueWrite(async () => {
    if (!isWeekName(week)) return { ok: false, reason: '周名非法', at: Date.now() };
    const v = validateText(rawText);
    if (v.error) {
      const at = Date.now();
      await writeStatus({ at, ok: false, action: 'edit', reason: v.error });
      return { ok: false, reason: v.error, at };
    }
    const now = Date.now();
    return runWrite('edit', week, (items) => {
      if (!items.some((it) => it.id === id)) {
        throw msgError('该消息已不存在（可能已被其他设备删除）', 'notfound', 404);
      }
      // LWW：只改 text 与 updatedAt，createdAt/author 保持不变（作者是发送者，不是编辑者）
      return items.map((it) => (it.id === id ? { ...it, text: v.text, updatedAt: now } : it));
    }, (r) => '编辑已保存，提交 ' + r.commitSha.slice(0, 7));
  });
}

export function deleteMessage(week, id) {
  return enqueueWrite(async () => {
    if (!isWeekName(week)) return { ok: false, reason: '周名非法', at: Date.now() };
    return runWrite('delete', week, (items) => {
      if (!items.some((it) => it.id === id)) {
        throw msgError('该消息已不存在（可能已被其他设备删除）', 'notfound', 404);
      }
      // 删到空也保留周文件：整周删除是显式操作（deleteWeek），不靠「删空即删文件」隐式发生
      return items.filter((it) => it.id !== id);
    }, (r) => '已删除，提交 ' + r.commitSha.slice(0, 7));
  });
}

export function deleteWeek(week) {
  return enqueueWrite(async () => {
    if (!isWeekName(week)) return { ok: false, reason: '周名非法', at: Date.now() };
    return runWrite('delete-week', week, () => null, (r) => '已删除整周文件，提交 ' + r.commitSha.slice(0, 7));
  });
}

// ===== 页面 → SW（页面只发消息，Git Data 流程一律在 SW 内执行）=====

async function sendToBackground(msg) {
  try {
    if (!chrome.runtime || !chrome.runtime.id) return { ok: false, reason: '扩展上下文已失效，请重开窗口' };
    const res = await chrome.runtime.sendMessage(msg);
    return res || { ok: false, reason: '后台无响应' };
  } catch (e) {
    return { ok: false, reason: '后台无响应：' + ((e && e.message) || e) };
  }
}

export async function requestPullMessages() {
  return sendToBackground({ type: 'github-messages-pull' });
}

export async function requestPushMessage(text) {
  return sendToBackground({ type: 'github-messages-send', text });
}

export async function requestEditMessage(week, id, text) {
  return sendToBackground({ type: 'github-messages-edit', week, id, text });
}

export async function requestDeleteMessage(week, id) {
  return sendToBackground({ type: 'github-messages-delete', week, id });
}

export async function requestDeleteWeek(week) {
  return sendToBackground({ type: 'github-messages-delete-week', week });
}
