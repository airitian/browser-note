// 同步引擎：异步后台、仅最终态、防抖折叠、失败重试、LWW 合并
import { getNotes, getNote, getSettings, cloudTargetKey, noteContentHash, createSerialQueue } from './storage.js';
import { uploadJson, downloadJson, listKeys } from './qiniu.js';
import {
  writeLiveSnapshot, pullLiveSnapshot, mergeLiveNotes, cleanupLiveSnapshots,
} from './live.js';
import { mergeHiddenNote, readHiddenDropIds, isHiddenTitle } from './hidden-notes.js';

let timer = null;
const pending = new Set();

// ===== 推送失败自动重试（指数退避 + 持久化 pending）=====
// 旧版失败只留失败戳、pending 在防抖触发时就被 clear，注释说「保留 pending
// 以便下次编辑时重试」但实际已清——不编辑就永远不补推。现在：
//   - 待推 ids 持久化到 pendingPushRetry（页面关掉/SW 回收也不丢）；
//   - 失败后按 5s→15s→45s→2m→5m 退避在本上下文定时重试，最多 8 次；
//   - 同时建 chrome.alarms 'pushRetry' 兜底：页面已关时 SW 被 alarm 唤醒
//     调 retryPendingPush 补推（background.js）；
//   - 成功才清对应 ids；达上限停自动重试但保留状态+失败戳，下次编辑/
//     手动保存/flush 仍会带上（scheduleSync 合并旧 ids）。
// 重试定时器回调在队列外调 runSyncIds 入队，不与串行队列死锁。
const PUSH_RETRY_KEY = 'pendingPushRetry';
const PUSH_RETRY_DELAYS = [5000, 15000, 45000, 120000, 300000];
const PUSH_RETRY_MAX = 8;
let retryTimer = null;

async function readPushRetry() {
  try {
    const r = await chrome.storage.local.get(PUSH_RETRY_KEY);
    const st = r[PUSH_RETRY_KEY];
    return st && typeof st === 'object' ? st : null;
  } catch (_) { return null; }
}

async function writePushRetry(st) {
  try {
    if (!st || (!st.full && !(Array.isArray(st.ids) && st.ids.length))) {
      await chrome.storage.local.remove(PUSH_RETRY_KEY);
    } else {
      await chrome.storage.local.set({ [PUSH_RETRY_KEY]: st });
    }
  } catch (_) { /* 状态落盘失败只影响重试，不阻断推送主流程 */ }
}

// 登记待推 ids（scheduleSync 防抖前先落盘，页面随即被关也不丢）
async function rememberPendingPush(ids, settings, full = false) {
  const old = await readPushRetry();
  const target = cloudTargetKey(settings);
  // 跨目标不合并旧 ids：换空间后旧 ids（含墓碑）不得带到新空间凭空造墓碑
  const sameTarget = old && old.target === target;
  const merged = new Set([...(sameTarget && Array.isArray(old.ids) ? old.ids : []), ...ids]);
  await writePushRetry({
    ids: [...merged],
    full: full || !!(sameTarget && old.full),
    // 新编辑重置 attempt：达上限后用户再编辑应恢复一轮自动退避，
    // 否则 attempt 只增不减、自动重试永久失效
    attempt: 0,
    nextAt: 0,
    target,
    error: '',
  });
}

// 推送成功：清掉已覆盖的 ids（full 成功清全部）；仍有剩余则保留待重试
async function clearPendingPush(ids, full = false) {
  if (full) { await writePushRetry(null); return; }
  const old = await readPushRetry();
  if (!old) return;
  const done = new Set(ids || []);
  const rest = (Array.isArray(old.ids) ? old.ids : []).filter((id) => !done.has(id));
  if (!rest.length && !old.full) { await writePushRetry(null); return; }
  // 部分成功不清零 attempt：否则间杂小成功可让退避计数反复归零、无限重试
  await writePushRetry({ ...old, ids: rest });
}

// 推送失败：保留 ids、attempt+1、排退避重试（定时器 + alarm 双通道）。
// 返回给状态提示用的后缀文案。stale（已换空间）不重试：旧 settings 推了也错。
async function schedulePushRetry(ids, settings, statusCb, reason, full = false) {
  const old = await readPushRetry();
  const target = cloudTargetKey(settings);
  const sameTarget = old && old.target === target;
  const merged = new Set([...(sameTarget && Array.isArray(old.ids) ? old.ids : []), ...(ids || [])]);
  const attempt = (sameTarget ? Number(old.attempt) || 0 : 0) + 1;
  const isFull = full || !!(sameTarget && old.full);
  if (attempt > PUSH_RETRY_MAX) {
    await writePushRetry({ ids: [...merged], full: isFull, attempt, nextAt: 0,
      target, error: String(reason || '') });
    return '（已自动重试 ' + PUSH_RETRY_MAX + ' 次仍失败，改动保留本地，下次编辑或手动保存时再推）';
  }
  const delay = PUSH_RETRY_DELAYS[Math.min(attempt - 1, PUSH_RETRY_DELAYS.length - 1)];
  const nextAt = Date.now() + delay;
  await writePushRetry({ ids: [...merged], full: isFull, attempt, nextAt,
    target, error: String(reason || '') });
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => { void retryPendingPush(settings, statusCb); }, delay);
  // alarm 兜底：页面关掉后 SW 仍会被唤醒补推。Chrome 对过近的 alarm 可能
  // 延迟到约 1 分钟，属兜底通道可接受；建 alarm 失败不影响页面内定时器
  try {
    if (chrome.alarms && chrome.alarms.create) {
      await chrome.alarms.create('pushRetry', { when: nextAt });
    }
  } catch (_) { /* 无 alarms 权限/上下文不支持时只靠定时器 */ }
  const sec = Math.round(delay / 1000);
  return '（将在 ' + (sec >= 60 ? Math.round(sec / 60) + ' 分钟' : sec + ' 秒')
    + '后自动重试，第 ' + attempt + '/' + PUSH_RETRY_MAX + ' 次）';
}

// 执行一次待重试推送（重试定时器 / SW alarm / 启动补推共用入口）。
// settings 缺省时读当前配置；目标已变更（换空间）则清状态不推旧数据。
// 返回 true=已发起/已清，false=无待推或未到期（force 可跳过到期检查）
export async function retryPendingPush(settings, statusCb, { force = false } = {}) {
  const st = await readPushRetry();
  if (!st || (!st.full && !(Array.isArray(st.ids) && st.ids.length))) return false;
  const s = hasCloud(settings) ? settings : await getSettings();
  if (!hasCloud(s)) return false;
  if (st.target && st.target !== cloudTargetKey(s)) { await writePushRetry(null); return false; }
  if (!force && Number(st.nextAt) > Date.now()) {
    // 未到期：本上下文补一个定时器（SW 冷启动时内存定时器已丢）
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { void retryPendingPush(s, statusCb); },
      Math.max(0, Number(st.nextAt) - Date.now()));
    return false;
  }
  if (st.full) await pushAll(s, statusCb);
  else await runSyncIds([...st.ids], s, statusCb);
  return true;
}

// 云写串行队列：runSyncIds/pushAll/recordChange/backupRecent/createSnapshot
// 共用一条 promise 链，后触发的排队执行、绝不并行。旧版无 in-flight 守卫，
// 慢网络下连续编辑或页面同步与 SW flush 并发时，旧正文/旧 live 快照的上传
// 后完成会盖掉云端新版（index 却已是新 updatedAt）。
// 注意：队列内的函数不得再调用队列函数（会自等死锁）——pullBeforePush 只走
// pullSync（拉取不入队）；rollbackTo/restoreDailyBackup 整体入队，内部
// 一律调 createSnapshotInner/recordChangeInner
const enqueueCloudWrite = createSerialQueue();

// 「已配置七牛云」判定（v0.7.13 收敛：此前 14 个导出函数头部各写一遍同一条件）。
// 只看 ak——与上传/下载/列举各链路的鉴权前提一致；各调用方对「未配置」的返回语义
// 不同（UI 要 []、回退要 throw、拉取要 'error'），所以这里只给布尔，不给默认值
function hasCloud(settings) {
  return !!(settings && settings.ak);
}

// 明确 404 才算「云端尚无此对象」；其余失败（网络/403/5xx/内容损坏）
// 一律中止覆盖写，不能当空数据把云端历史冲掉
function isNotFound(e) {
  return (e && e.status === 404) || /^下载失败 404/.test(String((e && e.message) || e));
}

// ===== 同步状态徽标：只认真实推送成功（v0.5.24）=====
// 历史假阳性：旧版页面 selectNote() 里 `settings && settings.ak ? 'synced' : 'local'`
// ——只要配置了 AK 就显示绿色"已同步"：从未推送、推送失败、本地有新改动，
// 全都骗成绿色。现在把"已同步"绑定到七牛上传链路真正返回（笔记文件 +
// notes/index.json 全部成功）后落下的持久化戳；页面每次从 storage 重新读取，
// 不在内存里永久缓存"已同步"，关窗重开也不会回到假阳性。
// 本状态【只读 UI 反馈】：不参与 ensurePulled / LWW / 删除 / 备份的任何决策。
const PUSH_SYNC_STATE_KEY = 'pushSyncState';

function errText(e) {
  return (e && e.message) || String(e || '未知错误');
}

// 状态戳统一写入（v0.7.13 收敛：此前 markPushOk/Fail/PullOk/Fail 四处各写一遍
// try { get 旧值 → 合并 → set } catch）。读旧值失败按 {} 起步；写入失败静默——
// 状态戳只影响 UI 徽标，绝不反向阻断同步主流程，也不参与任何同步决策
async function patchStatusKey(key, patch) {
  try {
    const r = await chrome.storage.local.get(key);
    const old = r[key] && typeof r[key] === 'object' ? r[key] : {};
    await chrome.storage.local.set({ [key]: { ...old, ...patch } });
  } catch (_) { /* 状态戳只影响 UI，存储异常绝不阻断主流程 */ }
}

// 成功戳：at=这次全量推送成功时刻；through=本次推送覆盖到的最新本地
// note.updatedAt（readSyncStatus 用它判断此后是否有未推送的新改动）；error 清空
async function markPushOk() {
  try {
    let through = 0;
    for (const n of Object.values(await getNotes())) {
      const t = Number((n && n.updatedAt) || 0);
      if (t > through) through = t;
    }
    await patchStatusKey(PUSH_SYNC_STATE_KEY, { at: Date.now(), through, error: '' });
  } catch (_) { /* 读不到笔记则不落成功戳：徽标保留旧状态，不误报「已同步」 */ }
}

// 失败戳：保留上次成功的 at/through 供回溯（patchStatusKey 读旧值合并），只写失败原因
async function markPushFail(reason) {
  await patchStatusKey(PUSH_SYNC_STATE_KEY, { error: String(reason || '未知错误') });
}

// ===== 拉取健康戳：连接失效不再被绿色「已同步」掩盖（2026-12-25 诊断修复）=====
// 历史事故（用户报告）：七牛测试域名回收 / 换域名后，上传走固定的
// uploadHost(region) 与 settings.domain 解耦，推送照常成功 → markPushOk 落成功戳
// → 状态灯每次自动保存都绿，但云端已完全拉不回来（pullSync 返回 'error' 被
// autoPullOnFocus / 启动 IIFE / 设置页静默吞掉）。根因是徽标只覆盖推送、
// 不覆盖拉取。这里给拉取结果留一枚【只读 UI】戳，与 pushSyncState 同款语义：
// 只在 pullSync 真实返回 'error'（远端不可达）时写失败，'ok'/'empty' 清空。
// 不参与 ensurePulled / LWW / 删除 / 备份 / 清空的任何决策。
const PULL_SYNC_STATE_KEY = 'pullSyncState';

async function markPullFail(reason) {
  await patchStatusKey(PULL_SYNC_STATE_KEY, { at: Date.now(), error: String(reason || '七牛云连接不可用') });
}

// 2026-12-30（v0.7.16）：成功拉取后清掉「拉取闸门导致的暂停推送」旧失败戳。
// 历史事故：v0.7.9 测试域名改 https 致证书不匹配、CDN 私有下载全挂，推送连续写
// 「推送前拉取云端失败，已暂停…」；v0.7.11 修复并重载后，拉取已成功，但
// readSyncStatus 第一条分支优先读 pushSyncState.error，旧戳未被清除，导致首次
// 打开仍显示「同步失败」直到下一次成功推送覆盖。成功拉取意味着闸门已恢复，
// 暂停理由消失；只清下面两类拉取闸门文案，其它推送错误（上传失败/配额等）保留。
const PULL_GATE_PUSH_ERRORS = [
  '推送前拉取云端失败',
  '首次拉取未完成，已暂停推送',
];

async function markPullOk() {
  await patchStatusKey(PULL_SYNC_STATE_KEY, { at: Date.now(), error: '' });
  try {
    const r = await chrome.storage.local.get(PUSH_SYNC_STATE_KEY);
    const st = r[PUSH_SYNC_STATE_KEY];
    if (st && typeof st.error === 'string'
      && PULL_GATE_PUSH_ERRORS.some((prefix) => st.error.startsWith(prefix))) {
      await patchStatusKey(PUSH_SYNC_STATE_KEY, { error: '' });
    }
  } catch (_) { /* 状态戳只影响 UI，绝不阻断同步主流程 */ }
}

// 只读判定（页面 await 调用）：返回 { key, msg }，key 与 setStatus 映射一一对应。
// 判定顺序：未启用云 → 进行中 → 最近推送失败 → 最近拉取失败 →
//           已成功且覆盖最新本地改动 → 待同步。
// 只有第五支是绿色；"配置了 AK"或"推送成功"本身都不足以显示"已同步"。
export async function readSyncStatus(settings, { syncing = false } = {}) {
  if (!hasCloud(settings)) return { key: 'local', msg: '' };
  if (syncing) return { key: 'syncing', msg: '' };
  let st = null;
  try {
    const r = await chrome.storage.local.get(PUSH_SYNC_STATE_KEY);
    st = r[PUSH_SYNC_STATE_KEY];
  } catch (_) { return { key: 'pending', msg: '' }; }
  if (!st || typeof st !== 'object') return { key: 'pending', msg: '' };
  if (st.error) return { key: 'error', msg: String(st.error) };
  // 拉取侧不可达同样不许报绿：推送成功只证明「写上去」，不证明「连得上」。
  // 必须排在成功绿（at>0 分支）之前，否则下载域名已挂却每次自动保存都显示已同步。
  try {
    const rp = await chrome.storage.local.get(PULL_SYNC_STATE_KEY);
    const pst = rp[PULL_SYNC_STATE_KEY];
    if (pst && pst.error) return { key: 'error', msg: String(pst.error) };
  } catch (_) {
    // 读不到拉取戳时无法确认连接健康：保守显示待同步，绝不误报绿色
    return { key: 'pending', msg: '同步状态未知（无法读取连接状态）' };
  }
  if (Number(st.at) > 0) {
    try {
      const notes = await getNotes();
      let latest = 0;
      for (const n of Object.values(notes)) {
        const t = Number((n && n.updatedAt) || 0);
        if (t > latest) latest = t;
      }
      // through >= 最新本地改动时间 = 这一轮改动确实推上去了；否则只给"待同步"
      if (Number(st.through) >= latest) return { key: 'synced', msg: '' };
    } catch (_) { /* 读不到本地笔记时保守显示待同步，绝不误报绿色 */ }
  }
  return { key: 'pending', msg: '本地改动尚未成功推送到七牛云' };
}

async function pushNote(id, settings) {
  const note = await getNote(id);
  if (!note) return;
  await uploadJson('notes/' + id + '.json', note, settings);
}

async function pushIndex(settings) {
  const notes = await getNotes();
  // id 以字典 key 为准（单篇正文文件 notes/<key>.json 也是按 key 上传的）：
  // 旧版用 n.id，损坏/导入数据 key 与 n.id 不一致或缺失时 index 指向错误
  // 文件、长期不一致。非对象条目跳过，字段做类型兜底
  const local = Object.entries(notes)
    .filter(([, n]) => n && typeof n === 'object')
    .map(([id, n]) => ({
      id,
      title: typeof n.title === 'string' ? n.title : '',
      updatedAt: Number(n.updatedAt) || 0,
      deleted: !!n.deleted,
    }));
  // 本地索引直接覆盖云端（单一用户工具：以本地为权威来源）。
  // 曾经的"与云端并集合并"会导致本地删除/清永远无法生效——
  // 本地清空后任何一次同步都会把云端旧索引合并回来，数据反复复活，已废弃
  await uploadJson('notes/index.json', local, settings);
}

// 推送成功后补写一份实时快照（全新 key → CDN 必然回源 → 别的浏览器秒级可见）。
// 失败绝不阻断主同步：旧 CDN 通道仍然可用，只是延迟照旧。
// 同时清理旧快照，避免空间线性增长。
async function pushLiveSnapshot(settings) {
  try {
    const r = await writeLiveSnapshot(settings);
    if (r) await cleanupLiveSnapshots(settings);
    return r;
  } catch (_) {
    return null;
  }
}

// 停输 800ms 后，将本次改动涉及的笔记 + 索引一起直传（最终态）
export function scheduleSync(noteId, settings, statusCb) {
  if (!hasCloud(settings)) {
    statusCb && statusCb('local');
    return;
  }
  pending.add(noteId);
  statusCb && statusCb('syncing');
  // 先落盘待推 ids：防抖 800ms 内页面被关，SW alarm/启动补推仍知道欠哪几篇
  void rememberPendingPush([noteId], settings);
  clearTimeout(timer);
  timer = setTimeout(() => {
    const ids = [...pending];
    pending.clear(); // 只清内存防抖集；持久化 pending 成功后才清（clearPendingPush）
    runSyncIds(ids, settings, statusCb);
  }, 800);
}

// 设置页换了目标空间后，旧页面/在途定时器闭包里捕获的旧 settings 不得再写云端：
// 否则会把笔记推回旧空间（或绕过新空间的 lastPullAt 闸门）。目标不一致直接放弃本次推送。
async function isStaleSettings(settings) {
  try {
    const cur = await getSettings();
    return cloudTargetKey(cur) !== cloudTargetKey(settings);
  } catch (_) {
    return false; // 读不到当前配置时不额外阻断既有流程
  }
}

// 推送前拉取合并（v0.7.4，走查第 4 条）：让 pushIndex 写出的索引 = 云端并集 + 本地删除/改动，
// 而不是长时间未拉取的旧本地索引。隐藏笔记的并发新增也在这次 pull 里按块合并。
// 返回 false 表示远端不可达——调用方应暂停本次推送。
async function pullBeforePush(settings) {
  const st = await pullSync(settings);
  return st !== 'error';
}

function runSyncIds(ids, settings, statusCb) {
  return enqueueCloudWrite(() => runSyncIdsInner(ids, settings, statusCb));
}

async function runSyncIdsInner(ids, settings, statusCb) {
  try {
    if (await isStaleSettings(settings)) {
      // 已换空间：旧目标的待重试作废（新空间推送走新 settings 重新登记）
      await clearPendingPush(ids, true);
      statusCb && statusCb('pending');
      return;
    }
    // 首次推送前必须已拉取过（ensurePulled）：没拉过就推会把云端索引
    // 覆写成本地子集（本地权威覆盖语义），其余笔记文件沦为孤儿
    if (!(await ensurePulled(settings))) {
      const reason = '首次拉取未完成，已暂停推送';
      // 闸门未过也必须留失败痕迹，不能停在旧的成功绿上；pending 保留退避重试
      const hint = await schedulePushRetry(ids, settings, statusCb, reason);
      await markPushFail(reason + hint);
      statusCb && statusCb('error', reason + hint);
      return;
    }
    // v0.7.4（走查第 4 条）：推送前先拉取合并云端，再落盘本地索引。
    // 历史问题：长时间保持聚焦的窗口不会触发 autoPullOnFocus；期间另一台浏览器
    // 推送了新笔记后，本窗口再编辑时 pushIndex 用本地旧索引整表覆盖云端，
    // 别处的新笔记从索引里消失（其他设备看不到，直到对方再次推送）。
    // 拉取不可达时暂停本次推送：此时硬推只会再次覆写云端索引。
    if (!(await pullBeforePush(settings))) {
      const reason = '推送前拉取云端失败，已暂停推送（避免覆盖云端索引）';
      const hint = await schedulePushRetry(ids, settings, statusCb, reason);
      await markPushFail(reason + hint);
      statusCb && statusCb('error', reason + hint);
      return;
    }
    for (const id of ids) await pushNote(id, settings);
    await pushIndex(settings);
    // pushIndex 内部 uploadJson('notes/index.json') 成功返回才落成功戳：
    // 这是"真推送到七牛云"的唯一凭据，早于它的任何一步失败都不算成功
    await markPushOk();
    await clearPendingPush(ids); // 成功才清持久化 pending
    // 实时快照另写：全新 key → CDN 必然回源 → 另一台浏览器切回窗口即见最新。
    // 放在 markPushOk 之后且失败静默：它是「快」的增强通道，不该影响「是否已同步」
    await pushLiveSnapshot(settings);
    // 同 pushAll：终态走只读判定，让拉取失败戳能压住"假绿"
    const st = await readSyncStatus(settings);
    statusCb && statusCb(st.key, st.msg);
  } catch (e) {
    // 失败保留持久化 pending 并退避自动重试，不再等下次编辑
    const hint = await schedulePushRetry(ids, settings, statusCb, errText(e));
    await markPushFail(errText(e) + hint);
    statusCb && statusCb('error', errText(e) + hint);
  }
}

// 立即把全部本地笔记 + 索引推上去
export function pushAll(settings, statusCb) {
  if (!hasCloud(settings)) {
    statusCb && statusCb('local');
    return Promise.resolve();
  }
  return enqueueCloudWrite(() => pushAllInner(settings, statusCb));
}

async function pushAllInner(settings, statusCb) {
  try {
    if (await isStaleSettings(settings)) {
      await clearPendingPush([], true);
      statusCb && statusCb('pending');
      return;
    }
    // 同 runSyncIds：未拉取过的浏览器禁止全量推送（防索引覆写）
    if (!(await ensurePulled(settings))) {
      const reason = '首次拉取未完成，已暂停推送';
      const hint = await schedulePushRetry([], settings, statusCb, reason, true);
      await markPushFail(reason + hint);
      statusCb && statusCb('error', reason + hint);
      return;
    }
    // 同 runSyncIds：推送前先拉取合并（全量推送同样可能把别处较新的正文/索引覆写回旧版本）
    if (!(await pullBeforePush(settings))) {
      const reason = '推送前拉取云端失败，已暂停推送（避免覆盖云端索引）';
      const hint = await schedulePushRetry([], settings, statusCb, reason, true);
      await markPushFail(reason + hint);
      statusCb && statusCb('error', reason + hint);
      return;
    }
    const notes = await getNotes();
    for (const id of Object.keys(notes)) await pushNote(id, settings);
    await pushIndex(settings);
    // 手动保存与自动 scheduleSync 共用同一条成功戳路径，两条入口状态一致
    await markPushOk();
    await clearPendingPush([], true); // 全量成功清全部待重试
    // 实时快照：关窗前的最后一次全量推送同样要写，否则关窗后对方仍看不到
    await pushLiveSnapshot(settings);
    // 终态统一由 readSyncStatus 判定：不能直接报 'synced'，否则推送成功会把
    // 拉取侧的失败戳整个盖掉（连接已死却每次自动保存都绿）
    const st = await readSyncStatus(settings);
    statusCb && statusCb(st.key, st.msg);
  } catch (e) {
    const hint = await schedulePushRetry([], settings, statusCb, errText(e), true);
    await markPushFail(errText(e) + hint);
    statusCb && statusCb('error', errText(e) + hint);
  }
}

// 从远端拉取并与本地按 updatedAt 合并（LWW，完全静默）。
// 返回值（供「未拉取过的浏览器禁止推送」闸门判定，见 ensurePulled）：
//   'ok'    已合并（无论是否有变更）
//   'empty' 云端无索引（404，全新用户）——没东西可拉，推送安全
//   'error' 远端不可达/内容非法——不可标记为已拉取
//
// v0.5.28：优先走【实时快照通道】——列举 notes/live/ 取最新一份全新 key，
// 一次 GET 拿到全部正文（全新 key 从未被 CDN 缓存 → 必然回源 → 拿到刚推送的
// 内容，绕开一年缓存）。通道不可用（列举失败/无快照/下载失败）时自动回退旧
// CDN 通道（notes/index.json + notes/<id>.json），行为退化为「最终一致」。
// 两条通道的合并语义完全一致（LWW + 墓碑标记 + 不删本地独有笔记）。
async function doPullSync(settings, onMerged, onDetail) {
  if (!hasCloud(settings)) return 'error';

  // ① 实时快照通道（首选）
  const live = await pullLiveSnapshot(settings);
  if (live && live.notes) {
    const { notes: merged, changed } = await mergeLiveNotes(live.notes);
    if (changed) {
      await chrome.storage.local.set({ notes: merged });
      onMerged && onMerged();
    }
    return 'ok';
  }

  // ② 旧 CDN 通道（兜底）
  let index;
  try {
    index = await downloadJson('notes/index.json', settings);
  } catch (e) {
    // 404 = 云端还没有索引（全新用户）：remote 可达、无数据可拉；
    // 其余（网络失败/403/5xx/域名错）一律视为未拉取
    if (!isNotFound(e) && onDetail) onDetail(e);
    return isNotFound(e) ? 'empty' : 'error';
  }
  if (!Array.isArray(index)) {
    if (onDetail) onDetail(new Error('索引内容不是数组'));
    return 'error';
  }
  const local = await getNotes();
  const merged = { ...local };
  let changed = false;
  // v0.7.4（走查第 6 条）：隐藏笔记即使远端索引 updatedAt 较旧，也要下载远端正文做块级合并
  const dropIds = await readHiddenDropIds();
  for (const entry of index) {
    const localNote = local[entry.id];
    if (localNote && !localNote.deleted && !entry.deleted
      && (isHiddenTitle(localNote.title) || isHiddenTitle(entry.title))) {
      let remoteNote = null;
      try {
        remoteNote = await downloadJson('notes/' + entry.id + '.json', settings);
      } catch (_) { /* 下载失败按原有 LWW 分支处理 */ }
      if (remoteNote && remoteNote.id === entry.id && !remoteNote.deleted) {
        const hm = mergeHiddenNote(localNote, remoteNote, dropIds);
        if (hm) {
          if (hm.changed) { merged[entry.id] = hm.note; changed = true; }
          continue;
        }
      }
    }
    // 同刻冲突 tie-breaker：updatedAt 相等但标题/墓碑不一致说明两侧同毫秒
    // 分叉，下载正文按内容哈希字典序定胜负（与 writeNotesMerged 同口径收敛）
    const tieConflict = localNote && entry.updatedAt === localNote.updatedAt
      && (entry.title !== localNote.title || !!entry.deleted !== !!localNote.deleted);
    if (tieConflict && !entry.deleted && !localNote.deleted) {
      let remoteNote = null;
      try { remoteNote = await downloadJson('notes/' + entry.id + '.json', settings); } catch (_) {}
      if (remoteNote && remoteNote.id === entry.id
        && noteContentHash(remoteNote) > noteContentHash(localNote)) {
        merged[entry.id] = remoteNote; changed = true;
      }
      continue;
    }
    if (!localNote || entry.updatedAt > localNote.updatedAt) {
      if (entry.deleted) {
        if (localNote && !localNote.deleted) {
          merged[entry.id] = { ...localNote, deleted: true };
          changed = true;
        }
        continue;
      }
      let remoteNote = null;
      try {
        remoteNote = await downloadJson('notes/' + entry.id + '.json', settings);
      } catch (_) {
        continue; // 云端笔记文件缺失（孤儿索引条目）：跳过，不影响其他笔记同步
      }
      // CDN 旧缓存防护：index 已更新但单篇固定 key 可能命中旧副本。
      // id 不符或正文 updatedAt 比 index 条目旧 → 不采纳（否则本地降级，
      // 随后 pushIndex 还会把云端 index 条目反向降级回旧版本）
      if (!remoteNote || remoteNote.id !== entry.id) continue;
      if ((Number(remoteNote.updatedAt) || 0) < (Number(entry.updatedAt) || 0)) continue;
      merged[entry.id] = remoteNote;
      changed = true;
    }
  }
  if (changed) {
    await chrome.storage.local.set({ notes: merged });
    onMerged && onMerged();
  }
  return 'ok';
}

// pullSync 对外入口：统一收口拉取结果，留连接健康戳（只读 UI 反馈）。
// 'ok'/'empty' = 远端可达（'empty' 是云端无索引的全新用户，不是失效）；
// 'error' = 远端不可达。两条通道（实时快照 / 旧 CDN）的最终结论都在这里，
// 页面启动、切回窗口、设置页、ensurePulled 等调用方无需各自留痕。
// 原契约「完全静默」保持不变：未预期异常也归一成 'error'，不向外抛。
export async function pullSync(settings, onMerged) {
  if (!hasCloud(settings)) return 'error'; // 仅本地：不是连接失效，不留戳
  // v0.7.11：失败时把底层错误详情（CDN/S3 各自状态码与原因）一并落盘——固定
  // 文案「七牛云连接不可用…」会把失败归因全部吞掉，线上只能看到失败而无法定位
  // （v0.7.10 就被这个问题拖了一轮）。详情截断到 240 字，仅作诊断，不参与决策。
  let detail = '';
  let st;
  try {
    st = await doPullSync(settings, onMerged, (e) => { detail = errText(e); });
  } catch (e) {
    st = 'error';
    detail = errText(e);
  }
  if (st === 'error') {
    const base = '七牛云连接不可用（无法拉取云端数据），请检查空间域名与密钥';
    await markPullFail(detail ? base + '：' + String(detail).slice(0, 240) : base);
  } else await markPullOk();
  return st;
}

// 推送闸门（跨浏览器数据安全）：「本地权威覆盖」语义下，一个从未拉取过云端
// 数据的浏览器一旦推送（关页面 flush-sync / 手动保存 / 停输 scheduleSync），
// 就会把云端索引覆写成自己的本地子集——其余笔记文件沦为孤儿（文件还在七牛，
// 但索引不再引用，同步再也拉不回来；其他浏览器本地副本不受影响，pull 不删本地）。
// 因此任何推送前都确保已成功拉取过：有 lastPullAt 直接放行；没有则先拉一次，
// 拉取可达（'ok'/'empty'）才落 lastPullAt 并放行，不可达（'error'）则暂停本次推送
// 落「已成功拉取」证明时绑定目标指纹：lastPullAt 只证明拉过某个空间，
// 内置 config.js 变更/手工改配置后旧戳不能放行新空间（saveSettings 的
// 清戳覆盖不到不走设置页的变更）。页面侧拉取成功后也应调这个函数落戳
export async function markLastPull(settings) {
  await chrome.storage.local.set({
    lastPullAt: Date.now(),
    lastPullTarget: cloudTargetKey(settings),
  });
}

async function ensurePulled(settings) {
  const p = await chrome.storage.local.get(['lastPullAt', 'lastPullTarget']);
  // 有戳且指纹与当前目标一致才放行；无指纹（旧数据/页面侧只落了
  // lastPullAt）按安全侧处理：重新拉一次再落带指纹的戳（多一次拉取，
  // 好过拿旧空间的证明放行新空间推送）
  if (p.lastPullAt && p.lastPullTarget === cloudTargetKey(settings)) return true;
  const st = await pullSync(settings);
  if (st === 'error') return false;
  await markLastPull(settings);
  return true;
}

// 变更记录：只存七牛云，本地不持久化。每次变更追加并保留最近 50 条（展示取最后 10 条）
export function recordChange(settings, entry) {
  if (!hasCloud(settings)) return Promise.resolve();
  return enqueueCloudWrite(() => recordChangeInner(settings, entry));
}

async function recordChangeInner(settings, entry) {
  // 旧窗口持有旧 settings 时不写回旧空间（同推送路径的 stale 守卫）
  if (await isStaleSettings(settings)) return;
  // 闸门：从未成功拉取过的浏览器不写云端（本地视图不完整，日志会缺前史）
  if (!(await ensurePulled(settings))) return;
  let log = [];
  try {
    log = await downloadJson('notes/changelog.json', settings);
    if (!Array.isArray(log)) throw new Error('云端 changelog 内容损坏，已中止覆盖');
  } catch (e) {
    // 只有明确 404（远端尚无记录）才按空日志起步；下载失败/内容损坏
    // 中止本次写入，绝不把历史截成一条覆盖上去
    if (!isNotFound(e)) throw e;
    log = [];
  }
  // 条目带唯一 cid，合并时按 cid 去重：两设备并发追加、或 CDN 读到旧日志
  // 时取并集而不是后写覆盖先写（旧条目无 cid 用内容本身作键兜底）
  const withId = { ...entry, cid: (entry && entry.cid) || (Date.now().toString(36)
    + Math.random().toString(36).slice(2, 8)) };
  const seen = new Set();
  const merged = [];
  for (const e of [...log, withId]) {
    if (!e || typeof e !== 'object') continue;
    const k = e.cid || JSON.stringify(e);
    if (seen.has(k)) continue;
    seen.add(k);
    merged.push(e);
  }
  merged.sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0));
  await uploadJson('notes/changelog.json', merged.slice(-50), settings);
}

// 拉取最近 10 条变更记录（新→旧）。
// 未配置密钥返回 []（v0.7.12：此前返回 null 供 UI 区分「加载失败」，但唯一调用方
// main.js 在调用前已拦截 !settings.ak，null 分支从未可达；失败与无记录同为 []）
export async function fetchChangelog(settings) {
  if (!hasCloud(settings)) return [];
  try {
    const log = await downloadJson('notes/changelog.json', settings);
    return Array.isArray(log) ? log.slice(-10).reverse() : [];
  } catch (_) {
    return [];
  }
}

function dateStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 每日备份：只备份近 days 天的笔记，存到七牛 backups/<日期>.json（本地不落盘）
export function backupRecent(settings, days = 7) {
  if (!hasCloud(settings)) return Promise.resolve(false);
  return enqueueCloudWrite(() => backupRecentInner(settings, days));
}

async function backupRecentInner(settings, days = 7) {
  if (await isStaleSettings(settings)) return false;
  // 闸门：从未成功拉取过的浏览器不写云端——它的本地视图不完整，这份备份会
  // 覆写云端更完整的当天备份（SW 定时备份路径也由此兜底）
  if (!(await ensurePulled(settings))) return false;
  // 备份前先拉取合并：长时间开着的旧窗口不能用旧子集覆盖另一设备
  // 当天更完整的备份；远端不可达则跳过本次（明天/下次再补）
  if (!(await pullBeforePush(settings))) return false;
  const notes = await getNotes();
  // 本地整个为空（如清空后）：不覆写云端备份——否则会把当天
  // 其他浏览器刚备份的好数据打成空文件（前几天的备份文件会幸存，但当天丢失）
  if (Object.keys(notes).length === 0) return false;
  const cutoff = Date.now() - days * 24 * 3600 * 1000;
  const recent = Object.values(notes).filter((n) => (n.updatedAt || 0) >= cutoff);
  const data = { date: dateStamp(), days, notes: recent };
  await uploadJson('backups/' + dateStamp() + '.json', data, settings);
  return true;
}

// 打开应用时兜底：距上次备份 >24h 则补一次，确保即使定时任务错过也基本一致
export async function maybeBackup(settings) {
  if (!hasCloud(settings)) return;
  const r = await chrome.storage.local.get('lastBackup');
  const last = r.lastBackup || 0;
  if (Date.now() - last > 24 * 3600 * 1000) {
    // 只有真备份成功才标戳；跳过/失败不标，下次启动继续补备，
    // 避免每日备份连续多日静默缺失、恢复时才发现没有
    const ok = await backupRecent(settings, 7).catch(() => false);
    if (ok) await chrome.storage.local.set({ lastBackup: Date.now() });
  }
}

// ===== 每日备份恢复（设置页 UI 接口）=====
// 接口（供设置页调用，本文件只提供后端）：
//   listDailyBackups(settings)
//     → Promise<Array<{date:'YYYY-MM-DD', key, fsize, putTime}>>，按日期新→旧。
//       未配置/列举失败抛错（UI 区分「无备份」空数组与「读不到」错误）。
//   restoreDailyBackup(settings, date, {force=false}={})
//     → Promise<{date, total, changed, forced, safety, safetyAt}>
//       total=备份内笔记数，changed=实际合并变更数，safety=安全快照条目或 null。
//       失败抛错且本地保持原样（下载/校验/安全快照任一失败都中止；
//       合并后推送失败恢复本地）。force=false 走 LWW 合并（本地更新的不回退、
//       本地已删的不复活）；force=true 备份版为准（updatedAt 推到现在，
//       可恢复误删/误改，仍先建安全快照可再回退回来）。
// 注意：每日备份只含备份时近 7 天改动过的笔记，是子集不是全量视图，
// 恢复是「合并」不是 rollbackTo 那种整表替换，不删备份外笔记。
export async function listDailyBackups(settings) {
  if (!hasCloud(settings)) throw new Error('未配置七牛同步，无法列举每日备份');
  const items = await listKeys(settings.ak, settings.sk, {
    bucket: settings.bucket, prefix: 'backups/', region: settings.region || 'z2',
  });
  const out = [];
  for (const it of items || []) {
    const m = /^backups\/(\d{4}-\d{2}-\d{2})\.json$/.exec(String((it && it.key) || ''));
    if (!m) continue;
    out.push({ date: m[1], key: it.key, fsize: Number(it.fsize) || 0, putTime: it.putTime });
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}

export function restoreDailyBackup(settings, date, opts = {}) {
  // 整体入串行队列：与排队推送/回退不交错（内部只调 Inner 版防死锁）
  return enqueueCloudWrite(() => restoreDailyBackupInner(settings, date, opts));
}

async function restoreDailyBackupInner(settings, date, { force = false } = {}) {
  if (!hasCloud(settings)) throw new Error('未配置七牛同步，无法恢复每日备份');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) throw new Error('备份日期格式非法');
  if (await isStaleSettings(settings)) throw new Error('配置已变更，请刷新设置页后重试');
  // 闸门+先拉取合并：本地为空/陈旧时若直接合并子集备份再 pushIndex，
  // 会把云端索引覆写成子集、备份外笔记变孤儿。先把云端并进本地再恢复
  if (!(await ensurePulled(settings))) throw new Error('首次拉取未完成，已取消恢复（远端不可达）');
  if (!(await pullBeforePush(settings))) throw new Error('拉取云端失败，已取消恢复（避免覆盖云端索引）');
  // 先下载校验，任何失败都不动本地
  let data = null;
  try {
    data = await downloadJson('backups/' + date + '.json', settings);
  } catch (e) {
    throw new Error(isNotFound(e)
      ? '该日期的每日备份不存在（' + date + '）'
      : '每日备份下载失败：' + errText(e));
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.notes)) {
    throw new Error('每日备份内容损坏，已中止恢复');
  }
  const remote = {};
  for (const n of data.notes) {
    if (n && typeof n === 'object' && typeof n.id === 'string' && n.id) remote[n.id] = n;
  }
  // 安全网先行（同 rollbackTo）：本地非空却建不成安全快照则中止。
  // 已在串行队列内，调 Inner 版避免自等死锁
  let safety = null;
  try {
    safety = await createSnapshotInner(settings, { auto: false });
  } catch (e) {
    throw new Error('无法创建安全快照（' + errText(e) + '），已取消恢复');
  }
  const current = await getNotes();
  if (!safety && Object.keys(current).length > 0) {
    throw new Error('无法创建安全快照，已取消恢复（当前数据未改动）');
  }
  return (async () => {
    const before = await getNotes();
    let merged;
    let changedIds = [];
    if (force) {
      const now = Date.now();
      merged = { ...before };
      for (const [id, n] of Object.entries(remote)) {
        merged[id] = { ...n, id, deleted: !!n.deleted, updatedAt: now };
        changedIds.push(id);
      }
    } else {
      // 现有合并逻辑：LWW + 隐藏笔记块级合并，不删本地独有笔记
      const r = await mergeLiveNotes(remote);
      merged = r.notes;
      changedIds = Object.keys(remote).filter(
        (id) => JSON.stringify(before[id]) !== JSON.stringify(merged[id]));
    }
    if (!changedIds.length) {
      return { date, total: Object.keys(remote).length, changed: 0,
        forced: !!force, safety: safety || null, safetyAt: safety ? safety.at : null };
    }
    await chrome.storage.local.set({ notes: merged });
    try {
      for (const id of changedIds) await pushNote(id, settings);
      await pushIndex(settings);
    } catch (e) {
      // 推送失败恢复本地（同 rollbackTo），安全快照仍在云端可再回退
      try { await chrome.storage.local.set({ notes: before }); } catch (_) { /* 安全快照兜底 */ }
      await markPushFail('每日备份恢复推送失败，已恢复本地：' + errText(e));
      throw new Error('恢复结果推送云端失败（' + errText(e) + '），本地已恢复为恢复前状态');
    }
    await markPushOk();
    await clearPendingPush(changedIds);
    try { await pushLiveSnapshot(settings); } catch (_) { /* 索引通道已成功 */ }
    try {
      await recordChangeInner(settings, {
        type: 'daily-backup-restore', date, t: Date.now(),
        restored: changedIds.length, forced: !!force,
      });
    } catch (_) { /* 变更记录失败不影响已完成的恢复（已在队列内，直接调 Inner 防死锁） */ }
    return { date, total: Object.keys(remote).length, changed: changedIds.length,
      forced: !!force, safety: safety || null, safetyAt: safety ? safety.at : null };
  })();
}

// ===== 小时级快照与手动回退（v0.5.14）=====
// 痛点：误删/误改后想回到几个小时前的状态。每日 backups/<日期>.json 粒度太粗，
// 且只含近 7 天改动过的笔记（不是完整视图），承担不了"回退"职责。
// 设计：
//   - SW 每小时（alarm 'hourlySnapshot'）+ 浏览器启动补跑，把【全量笔记】
//     （含墓碑——回退需要完整视图）存到 snapshots/<auto|manual>-<时间>.json；
//   - snapshots/index.json 维护可选列表（at/key/auto/条数），保留 7 天。
//     七牛管理 API 对该密钥无删除权限（401），旧文件物理留存，只能控制可选范围；
//   - 写快照与备份同款闸门：没成功拉取过不写（本地视图不完整）、本地为空不写；
//   - 回退 rollbackTo：先把当前状态存成手动快照（安全网，可再回退回来）→
//     本地替换为快照内容（updatedAt 统一推到当前时刻——回退是权威重置而非
//     时间倒流，确保其他浏览器下次拉取时按 LWW 采用这个状态）→ 快照之后
//     新建的笔记补墓碑一并推送（删除传播）→ 全量推送 → 变更记录留痕。
// 多浏览器语义：回退以本浏览器为准推向云端；其他浏览器下次拉取时按 LWW
// 采用（较新时间戳/墓碑压过其本地副本）。两端同时编辑的冲突不在管辖内
// （后推送者赢，既定代价）。
const SNAP_INDEX_KEY = 'snapshots/index.json';
const SNAP_KEEP_MS = 7 * 24 * 3600 * 1000; // 索引保留 7 天
// 本地待确认快照（pending）：新建快照的索引写进源站后，clouddn CDN 边缘节点
// 有传播延迟（测试域名实测可达 >10 分钟），期间 listSnapshots 从 CDN 读到的
// 还是旧索引——用户刚建的快照「不显示」，点回退也会被告知「快照不存在」。
// 对策：创建成功即把已知条目 {at,key,auto,n} 记本地；listSnapshots 每次把
// 云端索引 ∪ pending 合并返回，云端索引刷出来含同 at 条目后自动交棒移除。
// 最坏损失：列表多显示一条几分钟的旧条目（快照文件本身在源站，回退可用）
const SNAP_PENDING_KEY = 'pendingSnapshots';
const SNAP_PENDING_MAX = 20; // 防膨胀：只留最近 20 条待确认

// pending 列表读写（v0.7.13 收敛：此前四处各写一遍 get → Array.isArray 守卫 → set）。
// 读：脏数据/缺失一律归一为 []；写：按 at 新→旧排序并截断到 SNAP_PENDING_MAX。
// 两者都不吞错——由各调用方按自己的口径决定（addPendingSnapshot 让异常上抛，
// dropPendingAt / 索引合并 / 列表合并则 catch 后降级）
async function readPendingSnapshots() {
  const r = await chrome.storage.local.get(SNAP_PENDING_KEY);
  return Array.isArray(r[SNAP_PENDING_KEY]) ? r[SNAP_PENDING_KEY] : [];
}
async function writePendingSnapshots(list) {
  const p = list.slice().sort((a, b) => (Number(b && b.at) || 0) - (Number(a && a.at) || 0));
  await chrome.storage.local.set({ [SNAP_PENDING_KEY]: p.slice(0, SNAP_PENDING_MAX) });
}

// 记一条待确认快照（createSnapshot 的返回值即索引条目格式，直接存）
export async function addPendingSnapshot(entry) {
  if (!entry || typeof entry.at !== 'number' || !entry.key) return;
  const p = await readPendingSnapshots();
  if (p.some((e) => e && e.key === entry.key)) return; // 已记录（按 key 去重，同毫秒两份不误判）
  p.push({ at: entry.at, key: entry.key, auto: !!entry.auto, n: entry.n });
  await writePendingSnapshots(p);
}

// 交棒：云端索引已包含该条目 → 从 pending 移除，但保留 30 分钟宽限期。
// CDN 多边缘进度不一致：一个边缘刷出条目就交棒，之后 updateSnapIndex
// 从另一边缘读到更旧索引时 pending 已无此条目可并回，索引条目就丢了。
// 宽限期内 pending 继续参与每次索引合并（取并集），过期才真正交棒
const SNAP_PENDING_GRACE_MS = 30 * 60 * 1000;
async function dropPendingAt(at) {
  try {
    const p = await readPendingSnapshots();
    const next = p.filter((e) => !e || e.at !== at
      || Date.now() - (Number(e.at) || 0) < SNAP_PENDING_GRACE_MS);
    if (next.length !== p.length) await writePendingSnapshots(next);
  } catch (_) { /* 存储异常时下次再交棒 */ }
}

// 快照键时间戳：精确到毫秒 + 随机后缀。旧版只到秒：两设备同秒自动快照、
// 手动连点、回退安全网与另一手动快照同秒都会撞同一个 key 互相覆盖，
// 两个索引条目指向同一文件、回退内容与条目不符
function snapStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  const rand = Math.random().toString(36).slice(2, 8);
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${ms}-${rand}`;
}

// 创建全量快照。返回 {at, key, auto, n}；跳过条件（无 ak / 未拉取过 /
// 本地为空）返回 null；上传失败抛错（调用方可降级或中止，取决于场景）。
// onSkip（v0.5.22，可选）：跳过时回填人类可读原因，供后台写 autoSnapshotStatus
// 留痕。只回调、不改变返回契约（跳过仍返回 null），页面侧与 QA 老调用不受影响。
// 历史事故：后台跳过时一声不吭，用户只看到"自动快照一直没有"，无从排查。
export function createSnapshot(settings, opts = {}) {
  return enqueueCloudWrite(() => createSnapshotInner(settings, opts));
}

async function createSnapshotInner(settings, { auto = true, onSkip = null } = {}) {
  if (!hasCloud(settings)) {
    if (onSkip) onSkip('未配置七牛密钥，跳过');
    return null;
  }
  if (await isStaleSettings(settings)) {
    if (onSkip) onSkip('配置已变更（旧窗口），跳过快照');
    return null;
  }
  // 闸门：从未成功拉取过的浏览器不写云端——它的本地视图不完整，这份快照
  // 会覆写云端更完整的同一小时快照（与 backupRecent 同款理由）。
  // lastPullAt 被域名迁移清掉后，这里会先拉一次；'error' 不可达则暂停，
  // 绝不落戳——恢复路径就是本闸门自己，不需要也不允许旁路放行。
  if (!(await ensurePulled(settings))) {
    if (onSkip) onSkip('首次拉取未完成，已暂停快照（远端不可达）');
    return null;
  }
  // 快照前先拉取合并（同 backupRecent）：旧窗口的快照不能是旧子集，
  // 否则回退到它等于把别处的新笔记回退掉；不可达则跳过
  if (!(await pullBeforePush(settings))) {
    if (onSkip) onSkip('拉取云端失败，已暂停快照');
    return null;
  }
  const notes = await getNotes();
  if (Object.keys(notes).length === 0) {
    if (onSkip) onSkip('本地笔记为空，跳过');
    return null;
  }
  const at = Date.now();
  const key = `snapshots/${auto ? 'auto' : 'manual'}-${snapStamp(new Date(at))}.json`;
  await uploadJson(key, { at, auto, notes }, settings);
  const entry = { at, key, auto, n: Object.keys(notes).length };
  // pending 先行登记再更新索引：索引上传失败时快照文件已在云端，
  // pending 保证它仍出现在可回退列表（旧顺序下安全快照成孤儿找不回，
  // rollbackTo 还会因此中止）。索引失败不抛错——pending + 下次索引
  // 合并取并集会补上，文件本身可回退
  await addPendingSnapshot(entry);
  try {
    await updateSnapIndex(settings, entry);
  } catch (_) { /* pending 已登记，下次建快照时并入索引 */ }
  await chrome.storage.local.set({ lastSnapshotAt: at });
  // v0.5.25：自动快照同样立即进本地 pending。历史事故（2026-11-27 用户报告）：
  // 后台 createSnapshot 成功后只落 lastSnapshotAt/autoSnapshotStatus，没写 pending，
  // CDN 索引刷新前列表读不到新快照——状态说「12:26 已备份」，列表却只有两条
  // 10 月 pending 残留。页面手动创建/回退安全网都写了 pending，唯独后台漏掉。
  // 这里统一收口，所有创建路径都立刻可见；调用点重复的 addPendingSnapshot 按 key 去重。
  await addPendingSnapshot(entry);
  return entry;
}

// 快照索引：追加 + 时间倒序 + 剪掉超保留期条目。读-改-写存在多浏览器竞争
// （后写赢，可能丢另一浏览器刚追加的条目）——快照文件按分钟命名、内容不可变，
// 最坏损失是索引少一条，可接受；不上锁（个人工具，七牛也无 CAS 原语）
async function updateSnapIndex(settings, entry) {
  let idx = [];
  try {
    const cur = await downloadJson(SNAP_INDEX_KEY, settings);
    if (!Array.isArray(cur)) throw new Error('云端快照索引内容损坏，已中止覆盖');
    idx = cur;
  } catch (e) {
    // 只有明确 404 才按空索引起步；下载失败中止，绝不把其他设备/
    // 已交棒条目整表冲掉（pending 并集也补不回已交棒的）
    if (!isNotFound(e)) throw e;
    idx = [];
  }
  // v0.5.25：CDN 传播延迟下，downloadJson 读到的索引可能是几分钟前的旧版本。
  // 若直接「旧索引 + 新条目」覆盖写，会把期间别的浏览器/本浏览器刚追加的条目
  // 冲掉——2026-11-27 实测源站有 5 份 auto 快照文件，index.json 却只剩最后 1 条。
  // 把本地 pending 一并并入再上传：这些条目都是本机已成功上传过的真实快照，
  // 合并后云端索引最多短暂多一条（随后交棒去重），远好过静默丢失可回退记录。
  // 只在合并后去重 + 7 天剪枝，保留原有契约。
  try {
    for (const e of await readPendingSnapshots()) {
      if (!e || typeof e.at !== 'number' || !e.key) continue;
      if (!idx.some((x) => x && x.key === e.key)) idx.push(e);
    }
  } catch (_) { /* pending 读取失败不阻断索引更新 */ }
  if (!idx.some((x) => x && x.key === entry.key)) idx.push(entry);
  const cutoff = Date.now() - SNAP_KEEP_MS;
  idx = idx.filter((e) => e && e.at >= cutoff).sort((a, b) => b.at - a.at);
  await uploadJson(SNAP_INDEX_KEY, idx, settings);
}

// 可选快照列表（新→旧）。拉取失败返回 []（UI 展示空态）。
// 合并本地 pending：CDN 延迟期间刚建的快照先由本地条目顶上，云端索引
// 刷新出来含同 at 后自动交棒。rollbackTo 依赖本函数找条目 key，
// 因此 pending 条目在延迟期内同样可回退
export async function listSnapshots(settings) {
  if (!hasCloud(settings)) return [];
  let cloud = [];
  try {
    const idx = await downloadJson(SNAP_INDEX_KEY, settings);
    if (Array.isArray(idx)) cloud = idx;
  } catch (_) { /* 云端尚无索引或拉取失败 */ }
  let pending = [];
  try { pending = await readPendingSnapshots(); } catch (_) { /* 存储不可用则纯云端列表 */ }
  const merged = cloud.slice();
  for (const e of pending) {
    if (!e || typeof e.at !== 'number') continue;
    if (merged.some((x) => x && x.key === e.key)) {
      await dropPendingAt(e.at); // 云端已刷出，交棒（30 分钟宽限后才真正移除）
    } else {
      merged.push(e);
    }
  }
  return merged.sort((a, b) => b.at - a.at);
}

// 回退到指定快照（at 为快照时间戳）。返回 {restored, tombstoned, safetyAt, safety}。
// 任一前置失败（快照不存在/下载失败/内容损坏/安全快照创建失败）都抛错，
// 且本地数据保持原样——回退是破坏性操作，宁可中止不可半吊子
export function rollbackTo(settings, at) {
  // 整体入串行队列：本地替换+推送期间排队推送不得插入（内部调 Inner 防死锁）
  return enqueueCloudWrite(() => rollbackToInner(settings, at));
}

async function rollbackToInner(settings, at) {
  if (!hasCloud(settings)) throw new Error('未配置七牛同步，无法回退');
  if (await isStaleSettings(settings)) throw new Error('配置已变更，请刷新后重试');
  // 闸门+先拉取合并：本地为空/陈旧时直接推送快照索引会孤儿化快照后
  // 其他设备新建的笔记；先把云端并进本地，安全快照与墓碑计算才完整
  if (!(await ensurePulled(settings))) throw new Error('首次拉取未完成，已取消回退（远端不可达）');
  if (!(await pullBeforePush(settings))) throw new Error('拉取云端失败，已取消回退（避免覆盖云端索引）');
  const idx = await listSnapshots(settings); // 含 pending：CDN 延迟期内刚建的快照也能回退
  const entry = idx.find((e) => e && e.at === at);
  if (!entry) throw new Error('快照不存在或已超过保留期');
  // CDN 传播延迟：刚创建的快照文件可能几分钟内从边缘节点下载 404（实测 >10 分钟）。
  // 重试 3 次（间隔 3s）覆盖短延迟；仍失败给明确文案，用户知道是等 CDN 而非操作错
  let snap = null;
  for (let i = 0; i < 3 && !snap; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 3000));
    try {
      snap = await downloadJson(entry.key, settings);
    } catch (_) { /* 下次重试 */ }
  }
  if (!snap) throw new Error('快照文件下载失败（云端 CDN 生效中，请几分钟后重试）');
  if (!snap || typeof snap !== 'object' || !snap.notes || typeof snap.notes !== 'object') {
    throw new Error('快照内容损坏');
  }
  // 安全网：当前状态先存手动快照。本地为空时 createSnapshot 返回 null——
  // 无东西可保，放行；本地非空却没建成（闸门未过/上传失败）→ 中止回退，
  // 宁可推不回去，不可把用户当前数据裸奔替换掉。上传异常归一成一句人话，
  // UI 直接展示，不暴露底层 fetch 错误
  let safety = null;
  try {
    safety = await createSnapshotInner(settings, { auto: false });
  } catch (e) {
    throw new Error('无法创建安全快照（' + ((e && e.message) || e) + '），已取消回退');
  }
  const current = await getNotes();
  if (!safety && Object.keys(current).length > 0) {
    throw new Error('无法创建安全快照，已取消回退（当前数据未改动）');
  }
  const now = Date.now();
  const restored = {};
  for (const [id, n] of Object.entries(snap.notes)) {
    if (!n || typeof n !== 'object') continue;
    restored[id] = { ...n, updatedAt: now };
  }
  let tombstoned = 0;
  for (const [id, n] of Object.entries(current)) {
    // 快照之后新建的笔记：补墓碑随回退推送一起传播删除（其他浏览器 LWW 采用）
    if (!snap.notes[id]) {
      restored[id] = {
        id, title: '', content: '', deleted: true,
        createdAt: n.createdAt || now, updatedAt: now,
      };
      tombstoned++;
    }
  }
  await chrome.storage.local.set({ notes: restored });
  // v0.7.5（走查第 10 条）：「本地先替换」后若云端推送失败，旧版直接抛错留下
  // 「提示回退失败、本地却已被替换」的分裂状态。现在推送失败时把本地恢复成
  // 回退前的 current（安全网快照仍在云端），并落推送失败戳，错误信息讲清结果。
  try {
    for (const id of Object.keys(restored)) await pushNote(id, settings);
    await pushIndex(settings);
  } catch (e) {
    try { await chrome.storage.local.set({ notes: current }); } catch (_) { /* 恢复失败：安全网快照仍可再回退 */ }
    try { await markPushFail('回退结果推送云端失败，已恢复回退前本地状态：' + errText(e)); } catch (_) { /* 状态戳失败不影响主流程 */ }
    throw new Error('推送回退结果到云端失败（' + errText(e) + '），本地已恢复为回退前状态，可稍后重试');
  }
  // 回退也是一次真实全量推送：updatedAt 已统一推到当前时刻，落成功戳后
  // 徽标自然转绿；否则会永远停在"待同步"（同样不影响回退本身的同步语义）
  await markPushOk();
  // 回退结果也要走实时通道：否则其他浏览器要等 CDN 缓存过期才看到回退。
  // 实时通道/变更记录只是附带留痕：索引已推送成功，它们的失败不能把已完成的
  // 回退报成「回退失败」（否则用户以为本地没变，实际已回退）
  try { await pushLiveSnapshot(settings); } catch (_) { /* 旧索引通道已成功 */ }
  try {
    await recordChangeInner(settings, {
      type: 'rollback', at: entry.at, t: now,
      restored: Object.keys(snap.notes).length, tombstoned,
    });
  } catch (_) { /* 变更记录失败不影响已完成的回退 */ }
  // safety 带完整条目（{at,key,auto,n}）：UI 直接 addPendingSnapshot，
  // 回退后的安全网快照同样顶着 CDN 延迟立即显示在列表里
  return {
    restored: Object.keys(snap.notes).length,
    tombstoned,
    safetyAt: safety ? safety.at : null,
    safety: safety || null,
  };
}
