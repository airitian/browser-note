// 本地存储层：notes 字典 + settings + 跨窗口变更广播
const NOTES_KEY = 'notes';
const SETTINGS_KEY = 'settings';

import { DEFAULT_SETTINGS } from './config.js';

// 旧端点迁移（2026-11-26）：用户浏览器里可能存着历史 bucket/domain/region。
// 只认已知旧值，用户自行填的其他域名绝不覆盖；命中即改写并清 lastPullAt——
// 否则「已拉取过」闸门会放行直接推送，把本地子集覆写到新空间的权威索引上
// （跨浏览器丢数据的老坑，见 sync.js ensurePulled 注释）。
const LEGACY_BUCKETS = new Set(['browser-note', 'video2notehaiwai']);
const LEGACY_DOMAINS = new Set([
  'tmycvi0la.hn-bkt.clouddn.com',
  'tmralw2m1.hn-bkt.clouddn.com',
  'video.ainitian.cyou',
]);
const LEGACY_REGIONS = new Set(['na0']);

export async function migrateStoredSettings(s) {
  if (!s || typeof s !== 'object') return s;
  const next = { ...s };
  let changed = false;
  if (LEGACY_BUCKETS.has(next.bucket)) { next.bucket = DEFAULT_SETTINGS.bucket; changed = true; }
  if (LEGACY_DOMAINS.has(next.domain)) { next.domain = DEFAULT_SETTINGS.domain; changed = true; }
  if (LEGACY_REGIONS.has(next.region)) { next.region = DEFAULT_SETTINGS.region; changed = true; }
  if (!changed) return s;
  await chrome.storage.local.set({ [SETTINGS_KEY]: next, lastPullAt: 0 });
  // 上传/拉取戳证明的都是旧端点：换空间后一次没推过不能显示绿色"已同步"，
  // 旧连接失败戳也不该在新空间上继续报红
  await chrome.storage.local.remove(['pushSyncState', 'pullSyncState']);
  return next;
}

// 未单独保存过设置时，回落到代码内置的七牛配置
export async function getSettings() {
  const r = await chrome.storage.local.get(SETTINGS_KEY);
  if (!r[SETTINGS_KEY]) return { ...DEFAULT_SETTINGS };
  return migrateStoredSettings(r[SETTINGS_KEY]);
}

// 七牛目标空间的指纹：密钥/空间/域名/区域任一变化都算换目标。
// ensurePulled 只认 lastPullAt 这个“已成功拉取过”的证明——它是针对旧空间的，
// 换目标后必须作废，否则新空间拉取失败（如域名未生效）时仍会放行推送，
// 把本地子集覆写到新空间的权威索引上（其余笔记沦为孤儿）。
const TARGET_FIELDS = ['ak', 'sk', 'bucket', 'domain', 'region'];
export function cloudTargetKey(s) {
  const t = s || {};
  return TARGET_FIELDS.map((k) => String(t[k] == null ? '' : t[k]).trim()).join('\n');
}

export async function saveSettings(s) {
  let prev = null;
  try {
    const r = await chrome.storage.local.get(SETTINGS_KEY);
    prev = r[SETTINGS_KEY] || { ...DEFAULT_SETTINGS };
  } catch (_) {
    prev = null; // 读不到旧配置：按“目标可能已变”保守处理（清 lastPullAt 更安全）
  }
  await chrome.storage.local.set({ [SETTINGS_KEY]: s });
  // 密钥/空间一变，旧戳证明的就不是当前目标空间了：作废成功戳（徽标回落
  // "待同步"，下次真实推送成功再转绿）与旧连接失败戳。
  await chrome.storage.local.remove(['pushSyncState', 'pullSyncState']);
  // 换空间同理要清实时快照指纹：新空间里还没有任何 live 快照，若因"内容未变"
  // 跳过写入，实时通道在新空间会一直空转（拉取只能回退到旧索引通道）
  await chrome.storage.local.remove(['liveSnapshotFingerprint', 'liveSnapshotAt', 'liveSyncStatus']);
  // 目标真的变了才清同步闸门证明；同空间重存一次配置不清，避免离线时误伤可用性
  if (prev === null || cloudTargetKey(prev) !== cloudTargetKey(s)) {
    await chrome.storage.local.remove(['lastPullAt']);
  }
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
//      的一方（时间相同时以调用方为准，兼容乐观写入/墓碑同刻）。
// 返回合并后的完整 notes；调用方应把 notesCache 同步为该返回值。
let notesWriteChain = Promise.resolve();

export function writeNotesMerged(patch) {
  const run = async () => {
    const r = await chrome.storage.local.get(NOTES_KEY);
    const stored = (r && r[NOTES_KEY]) || {};
    const out = { ...stored };
    for (const [id, n] of Object.entries(patch || {})) {
      if (!n || typeof n !== 'object') continue;
      const old = stored[id];
      if (!old || typeof old !== 'object') { out[id] = n; continue; }
      const nAt = Number(n.updatedAt) || 0;
      const oAt = Number(old.updatedAt) || 0;
      if (nAt >= oAt) out[id] = n;
    }
    await chrome.storage.local.set({ [NOTES_KEY]: out });
    return out;
  };
  const p = notesWriteChain.then(run, run);
  notesWriteChain = p.then(() => {}, () => {});
  return p;
}

export async function getNote(id) {
  const notes = await getNotes();
  return notes[id] || null;
}

export async function upsertNote(note) {
  const notes = await getNotes();
  notes[note.id] = note;
  await chrome.storage.local.set({ [NOTES_KEY]: notes });
  return note;
}

export async function deleteNote(id) {
  const notes = await getNotes();
  delete notes[id];
  await chrome.storage.local.set({ [NOTES_KEY]: notes });
}

export async function listNotes() {
  const notes = await getNotes();
  return Object.values(notes).sort((a, b) => b.updatedAt - a.updatedAt);
}

export function onNotesChanged(cb) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[NOTES_KEY]) cb(changes[NOTES_KEY].newValue || {});
  });
}
