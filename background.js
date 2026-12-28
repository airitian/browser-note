// 后台 service worker：工具栏点击 → 独立窗口管理（尺寸/位置记忆）+ 每日备份调度
// 说明：MV3 弹窗（default_popup）既不能手动缩放、也无法偏移位置，因此默认入口
// 改为独立窗口（chrome.windows.create type=popup）：可自由拖拽调整，位置可编程控制。
import { getSettings } from './lib/storage.js';
import { backupRecent, pushAll, createSnapshot, retryPendingPush } from './lib/sync.js';
import { runFullBackup } from './lib/github-backup.js';

const BIG_URL = chrome.runtime.getURL('pages/main.html?mode=window');
const BOUNDS_KEY = 'windowBounds';
const WINID_KEY = 'appWinId';
const DEFAULT = { width: 600, height: 400 };
// 新建窗口时整体右移 100px（用户要求：默认打开位置往右移 100px）。
// 只对"无位置记忆"的新窗生效；用户手动拖过窗口后按记忆位置打开，不再偏移
const OFFSET_X = 100;

// 自动快照留痕键（v0.5.22）：每次后台尝试都写一条
// {at, ok, reason, trigger, snapshotAt}，由设置页「数据回退」卡片渲染。
// 历史事故（2026-10-15 用户报告）：v0.5.21 及以前后台取不到配置或闸门未过时
// 直接 return，catch 也把过程吞掉——用户只看到"自动快照一直没有"，却查不到
// 任何线索，连"到底跑没跑"都无法自证。失败必须可见，这是本次修复的硬要求。
const AUTO_SNAP_STATUS_KEY = 'autoSnapshotStatus';
// 启动补跑与 alarm 可能在 SW 同一次唤醒里并发；共享同一次执行，避免
// 同秒双快照互相覆盖（snapStamp 精确到秒）
let autoSnapshotRunning = null;

let saveTimer = null;

// 读取记忆的窗口参数：尺寸缺失或小得离谱（<600×400，属历史脏数据）则回默认；
// left/top 仅在用户拖动过窗口（有记忆）时才返回，否则交给浏览器默认定位 + 右移
async function getBounds() {
  const r = await chrome.storage.local.get(BOUNDS_KEY);
  const b = r[BOUNDS_KEY] || {};
  const out = { ...DEFAULT };
  if (b.width && b.height && b.width >= 600 && b.height >= 400) {
    out.width = b.width;
    out.height = b.height;
  }
  if (typeof b.left === 'number' && typeof b.top === 'number') {
    out.left = b.left;
    out.top = b.top;
  }
  return out;
}

// 开窗自愈：扩展更新/重载后的首次 windows.create 偶发解析不了扩展页 URL，
// Chromium 会把窗口退化成 about:blank/新标签页（用户实测：更新后首次打开是 Google 新标签页）。
// 校验窗口内任一 tab：没有任何扩展页 → 把活动 tab 直接导航到笔记页，用户无感修复。
// 只认 url/pendingUrl 明确以 chrome-extension:// 开头才算"已经是我们的页"——
// 无 tabs 权限时 chrome:// 页的 url 不可见（undefined），恰好落入"需要修复"分支，符合预期
async function healWindowUrl(winId) {
  try {
    const tabs = await chrome.tabs.query({ windowId: winId });
    if (!tabs || !tabs.length) return;
    const ours = tabs.some((t) => ((t.url || t.pendingUrl || '')).startsWith('chrome-extension://' + chrome.runtime.id + '/')); // 只认本扩展页，其他扩展 popup 不劫持
    if (ours) return;
    const tab = tabs.find((t) => t.active) || tabs[0];
    if (tab && tab.id != null) await chrome.tabs.update(tab.id, { url: BIG_URL });
  } catch (_) { /* 自愈失败不影响窗口已创建 */ }
}

// 开窗/关窗各触发一次 GitHub 全量备份（2026-12-25 用户要求，与每日首开兜底并存）。
// 不 await：Git Data 是几十次 API 的长流程，绝不能卡住开窗/关窗动作；
// ghFetch 连续 fetch 会不断重置 MV3 空闲计时器，SW 通常能撑到流程结束。
// 若浏览器整体退出把 SW 回收，githubBackupStatus 会停在 running（设置页可见），
// 下次开窗再推一次补上；模块内单飞守卫让同秒并发触发共享一次执行。
function triggerWindowBackup(trigger) {
  try { void runFullBackup({ trigger }).catch(() => {}); }
  catch (_) { /* 触发失败绝不影响窗口操作 */ }
}

// 工具栏连点防重入：并发调用共享同一次开窗，避免开出两个笔记窗、一个成孤儿
let openWinInFlight = null;
function openBigWindow(reset = false) {
  if (openWinInFlight) return openWinInFlight;
  openWinInFlight = doOpenBigWindow(reset).finally(() => { openWinInFlight = null; });
  return openWinInFlight;
}

async function doOpenBigWindow(reset = false) {
  if (reset) await chrome.storage.local.remove(BOUNDS_KEY);
  const bounds = await getBounds();
  const s = await chrome.storage.local.get(WINID_KEY);
  if (s[WINID_KEY] != null) {
    try {
      const w = await chrome.windows.get(s[WINID_KEY]);
      // 窗口 ID 只保证单会话唯一：重启后可能被无关窗口复用。只复用 popup 类型
      // 且 tab 不是明确的外站页面时才认领；普通浏览窗口绝不聚焦/导航劫持
      let reusable = !!(w && w.type === 'popup');
      if (reusable) {
        const tabs = await chrome.tabs.query({ windowId: w.id });
        const foreign = (tabs || []).some((t) => {
          const u = t.url || t.pendingUrl || '';
          return u && !u.startsWith('chrome-extension://') && u !== 'about:blank'
            && !u.startsWith('chrome://newtab');
        });
        if (foreign) reusable = false;
      }
      if (w && reusable) {
        // reset 时把已开着的窗口直接拉回默认尺寸，而不是再开一个新窗
        await chrome.windows.update(w.id, reset
          ? { focused: true, width: bounds.width, height: bounds.height }
          : { focused: true });
        // 上次更新可能留下 newtab 空壳窗：聚焦的同时顺手修好
        await healWindowUrl(w.id);
        // 复用已开窗口也算「开窗」：与新建窗口路径对称，同样推一次
        triggerWindowBackup('open');
        return;
      }
    } catch (_) {
      // 窗口已不存在
    }
    // 记录失效（窗口不存在/被无关窗口复用）：清掉后走新建路径
    try { await chrome.storage.local.remove(WINID_KEY); } catch (_) {}
  }
  const createOpts = {
    url: BIG_URL,
    type: 'popup',
    width: bounds.width,
    height: bounds.height,
    focused: true,
  };
  if (typeof bounds.left === 'number') createOpts.left = bounds.left;
  if (typeof bounds.top === 'number') createOpts.top = bounds.top;
  let win;
  try {
    win = await chrome.windows.create(createOpts);
  } catch (_) {
    // 位置/尺寸含历史脏数据时降级重试：去掉 left/top，交给浏览器默认定位
    win = await chrome.windows.create({
      url: BIG_URL, type: 'popup', width: bounds.width, height: bounds.height, focused: true,
    });
  }
  await chrome.storage.local.set({ [WINID_KEY]: win.id });
  // 更新换装瞬间的首次创建可能落地成新标签页：校验并导航修复
  await healWindowUrl(win.id);
  // 无位置记忆的新窗：创建后整体右移 100px（读实际落点再偏移，不依赖屏幕坐标计算）
  if (typeof bounds.left !== 'number') {
    try {
      const cur = await chrome.windows.get(win.id);
      if (cur && typeof cur.left === 'number' && cur.left > -30000) {
        await chrome.windows.update(win.id, { left: cur.left + OFFSET_X });
      }
    } catch (_) {
      // 读取落点失败不影响窗口已创建
    }
  }
  // 新窗已创建并自愈完成，此时才算「开窗成功」，再推一次
  triggerWindowBackup('open');
}

// 工具栏图标点击 → 打开独立窗口（无 default_popup 时 onClicked 才会触发）
chrome.action.onClicked.addListener(() => { openBigWindow(false); });

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;
  // 弹窗关闭时补推：SW 生命周期比 popup 长，防抖定时器被杀导致的最后一笔丢失
  if (msg.type === 'flush-sync') {
    // return true 保持通道：异步推送完成前 SW 不被回收，关窗补推不丢
    getSettings()
      .then(async (s) => { if (s && s.ak) await pushAll(s); })
      .catch(() => {})
      .finally(() => { try { sendResponse({ ok: true }); } catch (_) {} });
    return true;
  }
  // 页面启动兜底（v0.5.22）：页面是最可靠的"用户回来了"信号，请 SW 重建
  // 可能丢失的 alarm 并补跑一次快照。只走后台链路，不在页面直接写云；
  // ensurePulled 闸门与 in-flight 守卫仍在 SW 内，安全语义不变
  if (msg.type === 'ensure-alarms') {
    // return true 保持通道，异步链跑完前 SW 不被回收
    (async () => {
      await safeEnsureAlarm();
      await ensureSnapshotFresh();
    })().catch(() => {})
      .finally(() => { try { sendResponse({ ok: true }); } catch (_) {} });
    return true;
  }
  // GitHub 私有仓库全量备份（v0.5.23）：页面只发触发消息，Git Data 流程在 SW 执行。
  // return true 保持异步响应通道——SW 在 sendResponse 前不会被回收，
  // 避免"关窗丢数据"；模块内单飞守卫让手动/每日同秒触发共享一次执行。
  // 失败一律在 github-backup.js 内写状态且不标日期，下次打开自动重试。
  if (msg.type === 'github-full-backup') {
    // open/close 与 daily 一样是已知触发源，必须原样传下去：doRunFullBackup
    // 只对 'daily' 做 UTC 日期去重，其余 trigger 每次都跑一次完整比对流程。
    // 白名单之外的非法值一律归一 'manual'，不把外部字符串带进备份逻辑
    const trigger = ['daily', 'open', 'close'].includes(msg.trigger) ? msg.trigger : 'manual';
    runFullBackup({ trigger }).then(
      (r) => { try { sendResponse(r || { ok: false, reason: '后台无结果' }); } catch (_) { /* 页面已关闭 */ } },
      (e) => {
        try { sendResponse({ ok: false, reason: '后台异常：' + String((e && e.message) || e) }); }
        catch (_) { /* 页面已关闭 */ }
      }
    );
    return true;
  }
  // 消息箱（v0.6.0）：拉取与追加**全部在页面侧**执行，SW 不再有任何消息相关分支——
  // main.js 的 persist() 是整表写、页面 notesCache 是权威副本，SW 追加会被整表写覆盖。
});

// 关闭浏览器时：先同步到七牛，再关笔记窗（v0.5.27）。
// 笔记是 type=popup 的独立窗口；用户关掉最后一个普通浏览窗口（type=normal）后，
// Chrome 不会退出（popup 窗仍让进程存活），笔记窗会留下。此时页面 pagehide 的
// persist + flushSyncSafe 是否跑完并不可靠（防抖定时器随页面卸载被杀、MV3 SW
// 可能回收）。所以在 SW 里显式做一次全量推送：await pushAll 跑完再关窗，确保
// 最后一笔编辑先落到七牛云，避免关窗把未同步数据带走。边界：
//   ① 关的就是笔记窗自身 → 只清 WINID_KEY，不触发七牛全量同步（用户主动关，
//      页面 pagehide 已有兜底；且此时笔记窗已失效，推完也无处可关）。
//      但「关窗推一次 GitHub」在这里触发：这是笔记窗真正关闭的唯一收口点，
//      用户点 X 与下面 remove(appId) 引起的回调都走这里，天然恰好一次；
//   ② 还有其他 normal 窗口 → 不动，浏览器还在用；
//   ③ 无 appWinId / getAll 抛错 → 静默空操作；
//   ④ pushAll 内部吞掉所有错误（失败只 markPushFail），无论成功失败都继续关窗，
//      绝不让同步失败把用户卡在孤儿窗里；getSettings 走页面同款带内置回退口径
//      （不可用 SW 快照专用的 getStoredSettings，否则未保存过配置的 profile 不推）；
//   ⑤ 只认 type=normal 为"浏览窗口"，devtools / 别的扩展 popup 不算，
//      避免开着 F12 时把笔记窗误判成"浏览器还在"而漏做同步与关闭；
//   ⑥ SW 存活：pushAll 内部连续 fetch 会不断重置 MV3 空闲计时器，撑到同步完成。
async function syncThenCloseAppWindow(removedWinId) {
  let appId;
  try {
    const s = await chrome.storage.local.get(WINID_KEY);
    appId = s[WINID_KEY];
  } catch (_) { return; }
  if (appId == null) return;
  // 笔记窗自己被关（用户点 X，或后续我们 remove 触发的回调）：清记录，不级联。
  // 同时触发关窗 GitHub 备份：两条关闭路径都收口于此，避免各挂一处导致重复推送
  if (appId === removedWinId) {
    try { await chrome.storage.local.remove(WINID_KEY); } catch (_) {}
    triggerWindowBackup('close');
    return;
  }
  let windows = [];
  try {
    windows = await chrome.windows.getAll();
  } catch (_) { return; }
  const hasBrowserWindow = (windows || []).some(
    (w) => w && w.type === 'normal' && w.id !== removedWinId,
  );
  if (hasBrowserWindow) return;

  // 关键顺序：先同步到七牛（await 跑完），再关笔记窗。pushAll 内部已吞错误，
  // 这里再包一层防御；getSettings 用带内置回退的页面口径，保证在用的 profile 能推。
  try {
    const settings = await getSettings();
    if (settings && settings.ak) await pushAll(settings);
  } catch (_) { /* 同步失败也不阻断关窗 */ }

  // 同步耗时期间用户可能新开了浏览窗口：remove 前复查，有 normal 窗口则不关笔记窗
  try {
    const nowWindows = await chrome.windows.getAll();
    if ((nowWindows || []).some((w) => w && w.type === 'normal')) return;
  } catch (_) { /* 复查失败按原路径继续关窗 */ }
  // 此处不再重复触发关窗备份：windows.remove(appId) 会再次进入 onRemoved，
  // 由上面 appId === removedWinId 分支统一收口，恰好一次
  try {
    await chrome.windows.remove(appId);
  } catch (_) { /* 笔记窗可能已被关，或浏览器正在整体退出 */ }
  try { await chrome.storage.local.remove(WINID_KEY); } catch (_) {}
}

chrome.windows.onRemoved.addListener(async (winId) => {
  await syncThenCloseAppWindow(winId);
});

chrome.windows.onBoundsChanged.addListener(async (win) => {
  if (win.type !== 'popup') return;
  const s = await chrome.storage.local.get(WINID_KEY);
  if (s[WINID_KEY] !== win.id) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    chrome.storage.local.set({
      [BOUNDS_KEY]: {
        width: win.width,
        height: win.height,
        left: win.left,
        top: win.top,
      },
    });
  }, 400);
});

// 每日备份（近 7 天）调度：周期 1440 分钟，SW 在后台唤醒时执行
// 每小时全量快照（数据回退用，v0.5.14）：周期 60 分钟，SW 唤醒时执行
// 定时器重建（v0.5.22）：旧版两处缺陷——① 调用方未 await，SW 冷启动可能在
// create 完成前被回收，alarm 静默丢失，自动快照/备份再也不触发；② 只判断
// "是否存在"，旧版本残留的错误周期不会被纠正。现在两个 alarm 都校验周期，
// 缺失/漂移即重建；调用方一律 await，并在 alarm 事件与页面启动时再次自愈。
async function ensureAlarm() {
  const daily = await chrome.alarms.get('dailyBackup');
  if (!daily || daily.periodInMinutes !== 1440) {
    await chrome.alarms.create('dailyBackup', { periodInMinutes: 1440 });
  }
  const snap = await chrome.alarms.get('hourlySnapshot');
  if (!snap || snap.periodInMinutes !== 60) {
    await chrome.alarms.create('hourlySnapshot', { periodInMinutes: 60 });
  }
  // 推送重试兜底 alarm：持久化 pending 存在且未达重试上限时按 nextAt 重建
  // （页面内退避定时器随页面关闭消失，SW 靠这个 alarm 被唤醒补推；
  // 已到期则立即补推一次，不等 alarm 的最小延迟）
  try {
    const r = await chrome.storage.local.get('pendingPushRetry');
    const st = r.pendingPushRetry;
    if (st && (st.full || (Array.isArray(st.ids) && st.ids.length))
      && Number(st.attempt) <= 8) {
      if (Number(st.nextAt) > Date.now()) {
        await chrome.alarms.create('pushRetry', { when: Number(st.nextAt) });
      } else {
        void retryPendingPush().catch(() => {}); // nextAt 缺失/已到期都立即补推，关页后重试链不断
      }
    }
  } catch (_) { /* 重试 alarm 重建失败下次唤醒再补 */ }
}

// 定时器 API 异常不能阻断快照主流程，但必须留痕（不再是彻底静默）
async function safeEnsureAlarm() {
  try { await ensureAlarm(); }
  catch (e) { console.warn('[browser-note] 重建定时 alarm 失败：' + ((e && e.message) || e)); }
}

// SW 侧读取【显式保存】的 settings（与页面 getSettings 的内置回退相区分）。
// 历史背景：这里刻意不回退 DEFAULT_SETTINGS，是为了防止从未配置过的 profile
// 在浏览器启动瞬间拿内置密钥同步（拉别人云端数据进本地、还往上写快照）。
// v0.5.22 修正：仅"显式保存过"的 profile 走这里；从未保存过、但本地已有笔记
// 的在用 profile 走下方 getSnapshotSettings 的受限回退——解决"密钥只写在
// gitignore 的 config.js、从没点过设置页保存 → 后台两条路径永远拿空配置"
// 的静默失效（2026-10-15 用户报告）。
async function getStoredSettings() {
  const r = await chrome.storage.local.get('settings');
  return r.settings || null;
}

// 自动快照专用配置解析（v0.5.22）：
//  1) 用户显式保存过 settings → 原样尊重；ak 为空即视为"主动关闭同步"，不回退，
//     否则会把用户明确关掉的同步又用内置密钥打开；
//  2) 从未保存过 → 只有本地已有笔记（证明是在用的旧 profile，而非全新安装/
//     测试 profile）才回退 getSettings() 的内置密钥，与页面启动口径一致；
//     本地为空直接跳过，连网络请求都不发，守住"不配置则仅本地保存"的承诺。
// 安全检查全部留在 createSnapshot 内部（ensurePulled 先拉后写、本地为空不写），
// 这里只决定"用哪套配置"，绝不绕过闸门。
async function getSnapshotSettings() {
  const explicit = await getStoredSettings();
  if (explicit) {
    return {
      settings: explicit.ak ? explicit : null,
      source: explicit.ak ? 'stored' : 'disabled',
    };
  }
  const local = await chrome.storage.local.get('notes');
  if (!local.notes || typeof local.notes !== 'object' || !Object.keys(local.notes).length) {
    return { settings: null, source: 'empty-local' };
  }
  const fallback = await getSettings();
  return fallback && fallback.ak
    ? { settings: fallback, source: 'builtin' }
    : { settings: null, source: 'no-key' };
}

// 自动快照留痕（v0.5.22）：成功/失败/跳过都落一条状态，设置页可读。
// 写入失败只打 console.warn——留痕本身是保险，绝不能反过来阻断快照主流程。
async function recordAutoSnapshot({ ok, reason, trigger, snapshotAt }) {
  const status = {
    at: Date.now(),
    ok: !!ok,
    reason: reason || '',
    trigger: trigger || '',
    snapshotAt: snapshotAt || 0,
  };
  try {
    await chrome.storage.local.set({ [AUTO_SNAP_STATUS_KEY]: status });
  } catch (e) {
    console.warn('[browser-note] 自动快照状态写入失败：' + ((e && e.message) || e));
  }
}

async function doRunAutoSnapshot(trigger) {
  let ok = false;
  let reason = '';
  let snapshotAt = 0;
  try {
    const { settings, source } = await getSnapshotSettings();
    if (!settings) {
      // 跳过也留痕：用户能从设置页看到"为什么没有自动快照"，而不是一片空白
      reason = source === 'empty-local'
        ? '本地暂无笔记，跳过（全新浏览器或尚未使用）'
        : source === 'disabled' ? '已保存空配置，视为关闭同步，跳过'
          : '未配置七牛密钥，跳过';
    } else {
      // onSkip 只回填原因，不改变 createSnapshot 的返回契约（跳过仍返回 null）。
      // ensurePulled 闸门原样留在 sync.js：lastPullAt 被域名迁移清掉时会先拉一次，
      // 远端不可达则 'error' 暂停并在此留痕，绝不落戳绕过安全语义。
      let skipReason = '';
      const r = await createSnapshot(settings, {
        auto: true,
        onSkip: (why) => { skipReason = why || ''; },
      });
      if (r) {
        ok = true;
        snapshotAt = r.at;
      } else {
        reason = skipReason || '快照被跳过（本地为空或未完成首次拉取）';
      }
    }
  } catch (e) {
    // 上传/签名/网络异常：明确原因，不再吞掉
    reason = '快照失败：' + ((e && e.message) || e);
  }
  await recordAutoSnapshot({ ok, reason, trigger, snapshotAt });
}

function runAutoSnapshot(trigger) {
  if (autoSnapshotRunning) return autoSnapshotRunning;
  autoSnapshotRunning = doRunAutoSnapshot(trigger).finally(() => { autoSnapshotRunning = null; });
  return autoSnapshotRunning;
}

// 启动补跑：距上次快照 >50 分钟则立即补一份。定时 alarm 在浏览器关闭期间
// 不触发，开机首次启动兜底（与 createSnapshot 内部闸门叠加，双保险）。
// 跳过原因同样写进 autoSnapshotStatus，不再无声无息。
async function ensureSnapshotFresh() {
  try {
    const r = await chrome.storage.local.get('lastSnapshotAt');
    if (Date.now() - (r.lastSnapshotAt || 0) > 50 * 60 * 1000) {
      await runAutoSnapshot('startup');
    }
  } catch (e) {
    // 读取存储失败也应留痕：快照链路整体不可用，不能假装一切正常
    await recordAutoSnapshot({
      ok: false,
      reason: '启动补跑读取失败：' + ((e && e.message) || e),
      trigger: 'startup',
    });
  }
}

// 安装/更新/浏览器启动：重建 alarm + 快照补跑。
// （v0.3.1 一次性清空机制已整套删除：重置早已完成，残留触发只剩误清风险）
chrome.runtime.onInstalled.addListener(async () => {
  await safeEnsureAlarm();
  await ensureSnapshotFresh();
});

chrome.runtime.onStartup.addListener(async () => {
  // 窗口 ID 跨浏览器重启可能被无关窗口复用，启动先清记录防劫持
  try { await chrome.storage.local.remove(WINID_KEY); } catch (_) {}
  await safeEnsureAlarm();
  await ensureSnapshotFresh();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  // alarm 事件本身就是 SW 被唤醒的证据：顺手自愈被旧版本/异常弄丢的定时器
  await safeEnsureAlarm();
  if (alarm.name === 'hourlySnapshot') {
    // v0.5.22：与启动补跑同口径（显式配置优先 + 在用 profile 受限回退），
    // 失败/跳过全部留痕，不再静默 return
    await runAutoSnapshot('alarm');
    return;
  }
  if (alarm.name === 'pushRetry') {
    // 推送失败退避到期：SW 补推持久化 pending（页面开着时页面定时器可能
    // 已先推成功，此时状态已清、retryPendingPush 直接返回 false）
    await retryPendingPush().catch(() => {});
    return;
  }
  if (alarm.name !== 'dailyBackup') return;
  const s = await getSettings();
  if (s && s.ak) {
    // 只有真备份成功才落 lastBackup；跳过/失败不标戳，下次 alarm/启动补备
    const ok = await backupRecent(s, 7).catch(() => false);
    if (ok) await chrome.storage.local.set({ lastBackup: Date.now() });
  }
});
