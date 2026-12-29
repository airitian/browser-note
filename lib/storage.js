// 本地存储层：notes 字典 + settings + 跨窗口变更广播
const NOTES_KEY = 'notes';
const SETTINGS_KEY = 'settings';

// config.js 是 gitignore 的本地文件，干净克隆没有它：动态导入容错，缺失时用空默认，
  // 扩展仍可加载，用户在设置页填密钥即可（不再因缺文件整扩展白屏）
// 注意：service worker 禁止顶层 await，config 只能在 async 函数里懒加载
let defaultsPromise = null;
function loadDefaults() {
  if (!defaultsPromise) {
    defaultsPromise = import('./config.js').then((m) => m.DEFAULT_SETTINGS || {}).catch(() => ({}));
  }
  return defaultsPromise;
}

// 未单独保存过设置时，回落到代码内置的七牛配置
export async function getSettings() {
  const r = await chrome.storage.local.get(SETTINGS_KEY);
  if (!r[SETTINGS_KEY]) return { ...(await loadDefaults()) };
  return r[SETTINGS_KEY];
}

// 七牛目标空间的指纹：只存哈希，绝不把 AK/SK 明文拼进持久化键
// （lastPullTarget/pendingPushRetry.target 落盘曾多存两份 SK 明文）。
// SK 不参与目标身份：同空间只轮换 SK 不算换目标，不清闸门；
// 旧版明文指纹与新哈希必然不匹配，ensurePulled 会按安全侧重新拉一次。
function hashText(str) {
  let h1 = 5381; let h2 = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = ((h1 << 5) + h1 + c) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x01000193) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}
export function cloudTargetKey(s) {
  const t = s || {};
  const norm = (k) => {
    let v = String(t[k] == null ? '' : t[k]).trim();
    if (k === 'domain') v = v.replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
    if (k === 'region') v = v.toLowerCase();
    return v;
  };
  return 'v2:' + hashText(['ak', 'bucket', 'domain', 'region'].map(norm).join('\n'));
}

// 笔记内容稳定哈希（键排序后哈希）：LWW 同刻冲突的 tie-breaker，
// 两侧对同一内容算出同一哈希、字典序大者胜，保证最终收敛
export function noteContentHash(n) {
  const canon = (v) => {
    if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
    if (v && typeof v === 'object') {
      return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
    }
    return JSON.stringify(v == null ? null : v);
  };
  return hashText(canon(n || {}));
}

export async function saveSettings(s) {
  let prev = null;
  try {
    const r = await chrome.storage.local.get(SETTINGS_KEY);
    prev = r[SETTINGS_KEY] || { ...(await loadDefaults()) };
  } catch (_) {
    prev = null; // 读不到旧配置：按“目标可能已变”保守处理（清 lastPullAt 更安全）
  }
  const targetChanged = prev === null || cloudTargetKey(prev) !== cloudTargetKey(s);
  // settings 与闸门作废同批 set：旧版先写 settings、最后才清 lastPullAt，
  // 中途崩溃/被回收会留下「新目标 + 旧闸门证明」，旁路写云可绕过首次拉取。
  // 同批 set 后最坏只是下面的状态戳没清（只影响徽标/指纹，不影响安全闸门）
  const batch = { [SETTINGS_KEY]: s };
  // 目标真的变了才清同步闸门证明；同空间重存一次配置不清，避免离线时误伤可用性
  if (targetChanged) { batch.lastPullAt = 0; batch.lastPullTarget = ''; }
  await chrome.storage.local.set(batch);
  // 密钥/空间一变，旧戳证明的就不是当前目标空间了：作废成功戳（徽标回落
  // "待同步"，下次真实推送成功再转绿）与旧连接失败戳。实时快照指纹同理：
  // 新空间里还没有任何 live 快照，若因"内容未变"跳过写入，实时通道在
  // 新空间会一直空转（拉取只能回退到旧索引通道）。合并成一次 remove
  await chrome.storage.local.remove(['pushSyncState', 'pullSyncState',
    'liveSnapshotFingerprint', 'liveSnapshotAt', 'liveSyncStatus']);
  // 换目标后旧空间的待重试推送作废（sync.js retryPendingPush 也会按
  // target 指纹拦截，这里提前清掉避免 alarm 空唤醒）
  if (targetChanged) await chrome.storage.local.remove('pendingPushRetry');
}

export async function getNotes() {
  const r = await chrome.storage.local.get(NOTES_KEY);
  return r[NOTES_KEY] || {};
}

// 整表写 notes 的统一入口（v0.7.5，走查第 2 条）。
// 历史问题：页面把内存里的 notesCache 整表 set({notes}) 覆盖存储——两个窗口同时开着时，
// 后写的窗口会用它内存里的旧快照把另一个窗口刚新建/刚修改/刚打墓碑的条目整表抹掉
// （跨窗口旧快照覆盖）。「先 get 后 set」的读-改-写在没有串行队列时也会相互覆盖。
// 这里做两件事：
//   1) 同上下文内用 promise 链串行化（后一次调用等前一次落盘完成才读最新存储）；
//   2) 落盘前把 patch 与存储里的最新 notes 按条目合并：只存在于存储的条目（别的窗口
//      新建）保留；只存在于 patch 的条目（本窗口新建）写入；同 id 取 updatedAt 更大
//      的一方（同刻以内容哈希字典序定胜负，两侧一致收敛）。
// 返回合并后的完整 notes；调用方应把 notesCache 同步为该返回值。
const notesWriteChain = createSerialQueue();

// 模块内 promise 链串行队列（v0.7.12 收敛：此前 storage/sync/register-records 三处
// 各写一份相同模板）。语义：入队 fn 等前一个 fn settle（成功或失败）后才执行；
// 队列本身永不出错（链上挂的是吞错的 then），fn 的 rejection 原样返回给调用方。
// 注意：只在【同一 JS 上下文】内串行——页面与 SW 各有自己的队列，跨上下文仍靠
// chrome.storage 的读-改-写合并与 LWW 裁决，不要指望它替代那些机制。
export function createSerialQueue() {
  let chain = Promise.resolve();
  return (fn) => {
    const run = chain.then(fn, fn);
    chain = run.then(() => {}, () => {});
    return run;
  };
}

export function writeNotesMerged(patch) {
  return notesWriteChain(async () => {
    const r = await chrome.storage.local.get(NOTES_KEY);
    const stored = (r && r[NOTES_KEY]) || {};
    const out = { ...stored };
    for (const [id, n] of Object.entries(patch || {})) {
      if (!n || typeof n !== 'object') continue;
      const old = stored[id];
      if (!old || typeof old !== 'object') { out[id] = n; continue; }
      const nAt = Number(n.updatedAt) || 0;
      const oAt = Number(old.updatedAt) || 0;
      // 同刻冲突用内容哈希定胜负（两侧一致收敛），不再无条件以调用方为准
      if (nAt > oAt || (nAt === oAt && noteContentHash(n) > noteContentHash(old))) out[id] = n;
    }
    await chrome.storage.local.set({ [NOTES_KEY]: out });
    return out;
  });
}

export async function getNote(id) {
  const notes = await getNotes();
  return notes[id] || null;
}

export function onNotesChanged(cb) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[NOTES_KEY]) cb(changes[NOTES_KEY].newValue || {});
  });
}
