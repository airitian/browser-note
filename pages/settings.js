import { getSettings, saveSettings, cloudTargetKey, writeNotesMerged } from '../lib/storage.js';
import { pullSync, createSnapshot, listSnapshots, rollbackTo, addPendingSnapshot, markLastPull, listDailyBackups, restoreDailyBackup } from '../lib/sync.js';
import {
  getGithubBackupConfig, saveGithubBackupConfig, validateRepo,
  getGithubBackupStatus, markGithubPullOk, requestFullBackup, importFromGithubBackup,
} from '../lib/github-backup.js';
import { readLiveStatus } from '../lib/live.js';
import {
  getMessagesConfig, saveMessagesConfig, validateMessagesRepo, MAX_AUTHOR,
} from '../lib/messages.js';

const $ = (id) => document.getElementById(id);

// 相对时间：1 小时内显示分钟，24 小时内显示小时，更早显示月日时分
function relTime(ts) {
  const diff = Date.now() - ts;
  if (diff < 60e3) return '刚刚';
  if (diff < 3600e3) return Math.floor(diff / 60e3) + ' 分钟前';
  if (diff < 86400e3) return Math.floor(diff / 3600e3) + ' 小时前';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function absTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 快照/回退共用忙碌标志：防多个回退或回退与建快照并发交错
let snapBusy = false;
let snapRefreshSeq = 0; // 快照列表刷新序号：慢的旧结果不许盖掉新列表
let saveSettingsBusy = false;

// 落 lastPullAt 前校验当前配置指纹未变：保存 A 后又改存 B 时，A 的慢拉取
// 成功不能给从未拉取过的 B 落闸门戳（否则推送可覆写 B 的索引）
async function stampLastPullIfCurrent(s) {
  try {
    const cur = await getSettings();
    if (cloudTargetKey(cur) !== cloudTargetKey(s)) return false;
  } catch (_) { return false; }
  await markLastPull(s); // 同时落目标指纹，ensurePulled 据此放行
  return true;
}

function showSnapTip(text) {
  const tip = $('snapTip');
  tip.textContent = text;
  tip.hidden = false;
  clearTimeout(showSnapTip._t);
  showSnapTip._t = setTimeout(() => { tip.hidden = true; }, 4000);
}

// 自动快照留痕（v0.5.22）：后台每次尝试都写 chrome.storage.local.autoSnapshotStatus
// = {at, ok, reason, trigger, snapshotAt}。历史事故：v0.5.21 及以前后台取不到配置
// 或闸门未过时直接静默跳过，用户只看到"快照一直没有"却无从排查；这里把成功时间
// 与失败/跳过原因直接摆出来，用户可自查"自动快照到底跑没跑、为什么没跑"。
function snapTriggerText(trigger) {
  return trigger === 'alarm' ? '定时' : trigger === 'startup' ? '启动补跑' : '后台';
}

async function renderAutoSnapStatus() {
  const box = $('autoSnapStatus');
  if (!box) return; // 老版本 HTML 缺元素时不打断初始化
  let r = {};
  try {
    r = await chrome.storage.local.get(['autoSnapshotStatus', 'lastSnapshotAt']);
  } catch (_) { /* 存储不可用：展示降级文案，不抛错 */ }
  const st = r.autoSnapshotStatus;
  const last = r.lastSnapshotAt || 0;
  box.hidden = false;
  if (!st || typeof st.at !== 'number') {
    box.className = 'snap-status';
    box.textContent = '自动快照：尚无运行记录（每小时一次，浏览器启动也会补跑）。';
    return;
  }
  const when = absTime(st.at);
  const trigger = snapTriggerText(st.trigger);
  if (st.ok) {
    box.className = 'snap-status ok';
    box.textContent = `上次自动快照：${absTime(st.snapshotAt || st.at)}（${trigger}，尝试于 ${when}）`
      + (last ? `；最近一次快照（含手动）：${absTime(last)}` : '');
  } else {
    box.className = 'snap-status fail';
    box.textContent = `上次自动快照失败：${st.reason || '未知原因'}（${when}，${trigger}）`
      + (last ? `；最近一次成功快照：${absTime(last)}` : '；尚无成功快照');
  }
}

// 后台写入状态时实时刷新，用户开着设置页也能看到自动快照的结果
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.autoSnapshotStatus) renderAutoSnapStatus();
  // GitHub 全量备份状态由 SW 写入，开着设置页也能实时看到手动/每日结果
  if (changes.githubBackupStatus) renderGithubBackupStatus();
  if (changes.githubBackup) refreshGithubConfigForm();
  // 实时通道状态（推送写入 / 拉取命中与否）
  if (changes.liveSyncStatus) renderLiveStatus();
});

// ===== 实时同步通道状态（v0.5.28 引入）=====
// 通道命中与否是用户判断「另一台浏览器能不能立刻看到」的唯一客观依据，
// 必须显式呈现：pullMode='live' 说明拉取走的是实时快照（秒级可见），
// 'fallback' 说明实时通道不可用、已退回普通索引通道（CDN 缓存，可能延迟数分钟）。
async function renderLiveStatus() {
  const box = $('liveStatus');
  if (!box) return;
  let st = {};
  try {
    st = await readLiveStatus();
  } catch (_) { /* 存储不可用：展示降级文案 */ }
  box.hidden = false;
  const pushPart = st.pushAt
    ? `上次推送实时快照：${absTime(st.pushAt)}`
    : '尚未写入实时快照';
  if (st.pullMode === 'live') {
    box.className = 'snap-status ok';
    box.textContent = `实时通道：正常。${pushPart}；上次拉取命中实时快照（${relTime(st.pullAt)}），另一台浏览器可秒级看到。`;
  } else if (st.pullMode === 'fallback') {
    box.className = 'snap-status fail';
    box.textContent = `实时通道：已回退到普通索引通道${st.error ? '（' + st.error + '）' : ''}。${pushPart}。`
      + '此状态下另一台浏览器可能需等待数分钟才能看到新内容。';
  } else {
    box.className = 'snap-status';
    box.textContent = `实时通道：${pushPart}。下次拉取后这里会显示是否命中。`;
  }
}

// ===== GitHub 全量备份独立卡片（v0.5.23）=====
// 配置/状态/令牌全部走独立 storage key：设置页上方 saveSettings 构造的是固定
// 五字段整体覆盖，七牛配置一旦与 GitHub 配置同键保存就会被擦掉；SW 的
// getSnapshotSettings() 还依赖 settings.ak 空 = 主动关闭语义，更不能混写。
function flashGhTip(tip, text, ok) {
  if (!tip) return;
  tip.textContent = text;
  tip.className = ok ? 'saved-tip' : 'snap-status fail';
  tip.hidden = false;
  // 计时器挂在各自元素上：两个提示区若共用一个 timer，后一条会取消前一条的
  // 隐藏回调，导致前一条永远留在页面上（历史 saved/snapTip 也踩过同类坑）
  clearTimeout(tip._hideTimer);
  tip._hideTimer = setTimeout(() => { tip.hidden = true; }, 6000);
}

function showGhSavedTip(text, ok = true) {
  flashGhTip($('ghSavedTip'), text, ok);
}

function showGhBackupTip(text, ok = true) {
  flashGhTip($('ghBackupTip'), text, ok);
}

// 令牌字段永不回显已存值：只填占位说明，留空保存即保持原令牌。
// 明文 PAT 一旦渲染进 DOM（哪怕 type=password）就是多一个肩窥/截图外泄面。
let ghFormLoaded = null; // 上次回填的表单值，用于判断用户是否正在编辑
async function refreshGithubConfigForm(force = false) {
  const owner = $('ghOwner');
  const repo = $('ghRepo');
  const deviceName = $('ghDeviceName');
  const token = $('ghToken');
  if (!owner || !repo || !deviceName || !token) return;
  // 用户正在输入（聚焦/已改动/令牌框有内容）时，onChanged 触发的刷新不许覆盖
  if (!force && ghFormLoaded) {
    const focused = [owner, repo, deviceName, token].includes(document.activeElement);
    const dirty = token.value !== ''
      || owner.value !== ghFormLoaded.owner
      || repo.value !== ghFormLoaded.repo
      || deviceName.value !== ghFormLoaded.deviceName;
    if (focused || dirty) return;
  }
  let cfg;
  try {
    cfg = await getGithubBackupConfig();
  } catch (_) { return; }
  owner.value = cfg.owner || '';
  repo.value = cfg.repo || '';
  deviceName.value = cfg.deviceName || '';
  token.value = '';
  ghFormLoaded = { owner: owner.value, repo: repo.value, deviceName: deviceName.value };
  token.placeholder = cfg.token ? '已配置，留空则不修改' : '粘贴 fine-grained PAT';
}

async function renderGithubBackupStatus() {
  const box = $('ghStatus');
  if (!box) return;
  let data = { status: null, lastDate: '' };
  try {
    data = await getGithubBackupStatus();
  } catch (_) { /* 存储不可用：展示降级文案，不抛错 */ }
  const st = data.status;
  box.hidden = false;
  if (!st || typeof st.at !== 'number') {
    box.className = 'snap-status';
    box.textContent = 'GitHub 全量备份：尚无运行记录。保存配置后可手动触发，或等每日首次打开自动执行。';
    return;
  }
  const when = absTime(st.at);
  if (st.running) {
    // MV3 可能在长流程中回收 SW：停在 running 就是中断信号，不伪装成成功
    box.className = 'snap-status';
    box.textContent = `GitHub 全量备份进行中（开始于 ${when}）…若长时间不更新，`
      + '可能已被浏览器中断，下次打开笔记会自动重试。';
    return;
  }
  const skippedCount = st.skippedAssetCount || (st.skippedAssets ? st.skippedAssets.length : 0);
  const skipped = skippedCount
    ? '；跳过原图 ' + skippedCount + ' 张：'
      + (st.skippedAssets || []).slice(0, 5)
        .map((s) => s.name + '（' + s.reason + '）').join('、')
    : '';
  if (st.ok) {
    box.className = 'snap-status ok';
    // 开窗/关窗触发与每日首开、手动并列展示：trigger 不落到真实触发源会误导排查
    const trigText = st.trigger === 'daily' ? '每日自动'
      : st.trigger === 'open' ? '开窗触发'
        : st.trigger === 'close' ? '关窗触发' : '手动';
    box.textContent = `上次全量备份成功：${when}（${trigText}，`
      + `${st.noteCount || 0} 篇 / ${st.assetCount || 0} 张原图，`
      + `${st.committed ? '已提交' : '内容无差异未提交'}）`
      + (st.reason ? '；' + st.reason : '') + skipped
      + (data.lastDate ? `；UTC ${data.lastDate} 已执行` : '');
  } else {
    box.className = 'snap-status fail';
    box.textContent = `上次全量备份失败：${st.reason || '未知原因'}（${when}）`
      + (/令牌失效|401|403/.test(st.reason || '') ? '，请重新配置 fine-grained PAT' : '')
      + skipped;
  }
}

// 渲染快照列表（新→旧，最多 30 条）。无密钥/无快照/拉取失败都有明确空态。
// listSnapshots 已合并本地 pending（CDN 延迟期间刚建的快照）——这里只负责
// 把 pending 条目标出来（「生效中」+ 回退按钮 title 说明），让用户知道
// 它不是坏了，是云端 CDN 还在传播
async function refreshSnapshots() {
  const seq = ++snapRefreshSeq;
  const box = $('snapList');
  const s = await getSettings();
  if (seq !== snapRefreshSeq) return; // 已有更新的刷新在途，旧结果丢弃
  if (!s.ak) {
    box.innerHTML = '<p class="hint">配置并保存七牛密钥后可用。</p>';
    return;
  }
  let list = [];
  try {
    list = await listSnapshots(s);
  } catch (_) { /* listSnapshots 已内部容错，双保险 */ }
  if (seq !== snapRefreshSeq) return;
  if (!list.length) {
    box.innerHTML = '<p class="hint">暂无快照。每小时自动保存一份，也可点上方按钮立即创建。</p>';
    return;
  }
  const pend = new Set((await chrome.storage.local.get('pendingSnapshots')).pendingSnapshots?.map((e) => e.at) || []);
  if (seq !== snapRefreshSeq) return;
  box.innerHTML = '';
  for (const e of list.slice(0, 30)) {
    const row = document.createElement('div');
    row.className = 'snap-row';
    const time = document.createElement('span');
    time.className = 'snap-time';
    time.textContent = `${absTime(e.at)}（${relTime(e.at)}）`;
    const meta = document.createElement('span');
    meta.className = 'snap-meta';
    meta.textContent = `${e.auto ? '自动' : '手动'} · ${e.n} 条`;
    const btn = document.createElement('button');
    btn.textContent = '回退';
    btn.disabled = snapBusy;
    if (pend.has(e.at)) {
      // 刚从 CDN 延迟期顶上的条目：按钮仍可点（rollbackTo 有下载重试），
      // 但明确告知生效窗口，失败时用户知道该等而不是重试
      meta.textContent += ' · 生效中';
      btn.title = '快照已存入云端，CDN 正在传播（通常几分钟）。若回退失败请稍后重试';
    }
    btn.onclick = async () => {
      // 回退是破坏性操作：confirm 里讲清三条——安全网、传播范围、不可撤销性
      const ok = confirm(`确定把笔记回退到 ${absTime(e.at)} 的状态吗？\n\n`
        + '· 当前数据会先自动存为一份快照，可随时再回退回来\n'
        + '· 其他浏览器下次同步时会采用这个状态\n'
        + '· 回退后新建的笔记会被删除（以墓碑形式同步）');
      if (!ok) return;
      if (snapBusy) return;
      snapBusy = true;
      // 禁用全部回退按钮 + 建快照按钮，防并发交错
      box.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      $('snapNow').disabled = true;
      try {
        // 用最新 settings 而非渲染时闭包的旧配置（期间可能已换空间）
        const cur = await getSettings();
        if (!cur.ak) throw new Error('未配置七牛密钥');
        const r = await rollbackTo(cur, e.at);
        if (r.safety) await addPendingSnapshot(r.safety); // 安全网快照也顶着延迟立即显示
        showSnapTip(`已回退：恢复 ${r.restored} 条`
          + (r.tombstoned ? `，删除回退后新建的 ${r.tombstoned} 条` : ''));
      } catch (err) {
        showSnapTip('回退失败：' + (err && err.message ? err.message : err));
      }
      snapBusy = false;
      $('snapNow').disabled = false;
      box.querySelectorAll('button').forEach((b) => { b.disabled = false; });
      refreshSnapshots();
    };
    row.append(time, meta, btn);
    box.appendChild(row);
  }
}

$('snapNow').onclick = async () => {
  if (snapBusy) return;
  snapBusy = true;
  $('snapNow').disabled = true;
  const box = $('snapList');
  if (box) box.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  try {
  const s = await getSettings();
  if (!s.ak) { showSnapTip('请先保存七牛密钥'); return; }
  try {
    const r = await createSnapshot(s, { auto: false });
    if (r) {
      await addPendingSnapshot(r); // 立即顶上列表，不等 CDN 索引刷新
      showSnapTip(`快照已创建（${r.n} 条）——已存入云端，列表重开本页刷新`);
    } else {
      showSnapTip('本地为空或未完成首次拉取，已跳过');
    }
  } catch (err) {
    showSnapTip('创建失败：' + (err && err.message ? err.message : err));
  }
  } catch (err) {
    showSnapTip('创建失败：' + (err && err.message ? err.message : err));
  } finally {
    snapBusy = false;
    $('snapNow').disabled = false;
  }
  refreshSnapshots();
  renderAutoSnapStatus(); // 手动快照会更新 lastSnapshotAt，状态栏同步刷新
};

(async () => {
  const s = await getSettings();
  // AK/SK 不回显明文到 DOM：留空=不修改已保存密钥（placeholder 已说明）
  $('ak').value = ''; $('ak').placeholder = s.ak ? '已配置，留空不修改' : 'AccessKey';
  $('sk').value = ''; $('sk').placeholder = s.sk ? '已配置，留空不修改' : 'SecretKey';
  $('bucket').value = s.bucket || '';
  $('domain').value = s.domain || '';
  $('region').value = s.region || 'z2';
  renderAutoSnapStatus();
  refreshSnapshots();
  refreshGithubConfigForm();
  renderGithubBackupStatus();
  renderLiveStatus();
  refreshMessagesForm();
  // 旧消息面板（v0.5.x）遗留键下线后必须清掉，避免白占 storage.local 配额
})();

$('saveSettings').onclick = async () => {
  if (saveSettingsBusy) return;
  saveSettingsBusy = true;
  $('saveSettings').disabled = true;
  try {
  const prev = await getSettings();
  const s = {
    ak: $('ak').value.trim() || prev.ak || '',
    sk: $('sk').value.trim() || prev.sk || '',
    bucket: $('bucket').value.trim(),
    domain: $('domain').value.trim(),
    region: $('region').value,
  };
  await saveSettings(s);
  // 配好密钥立即从云端拉取一次（只拉不推——此刻本地可能还是空的，推送会按
  // 「本地权威覆盖」把云端索引打小）。拉取可达（含云端无索引）落 lastPullAt，
  // 推送闸门由此放行；失败不影响保存，主页面打开时会重试。
  // 2026-12-25 修复：旧版无论拉取是否成功都只弹「已保存」，七牛测试域名
  // 被回收/换域名时用户完全无从察觉——保存提示必须区分连接是否可用。
  let pullFailed = false;
  if (s.ak) {
    try {
      const st = await pullSync(s);
      if (st !== 'error') {
        // 配置已被后续保存改掉时不落戳，避免给新空间伪造拉取证明
        if (!(await stampLastPullIfCurrent(s))) pullFailed = true;
      } else pullFailed = true;
    } catch (_) { pullFailed = true; /* 拉取失败不阻塞保存提示 */ }
  }
  const tip = $('saved');
  tip.textContent = pullFailed ? '已保存，但七牛云连接失败（无法拉取云端数据）' : '已保存';
  // 只改颜色不碰 display：带 hidden 的元素被作者样式设 display 会整页黑屏
  tip.style.color = pullFailed ? '#A32D2D' : '';
  tip.hidden = false;
  clearTimeout(tip._hideTimer); // 连续保存时旧定时器不许提前隐藏新提示
  tip._hideTimer = setTimeout(() => (tip.hidden = true), pullFailed ? 6000 : 1500);
  refreshSnapshots();
  } catch (e) {
    const tip = $('saved');
    tip.textContent = '保存失败：' + ((e && e.message) || e);
    tip.style.color = '#A32D2D';
    tip.hidden = false;
    clearTimeout(tip._hideTimer);
    tip._hideTimer = setTimeout(() => (tip.hidden = true), 6000);
  } finally {
    saveSettingsBusy = false;
    $('saveSettings').disabled = false;
  }
};

// GitHub 配置独立保存按钮：独立校验，绝不走上方固定五字段的 saveSettings。
// 校验失败不保存、不反复弹窗——只用行内 tip 且按钮在途禁用（节流）。
let ghSaveBusy = false;
$('ghSaveConfig').onclick = async () => {
  if (ghSaveBusy) return;
  ghSaveBusy = true; // busy 必须在第一个 await 前同步置位，防双击并发保存
  const btn = $('ghSaveConfig');
  btn.disabled = true;
  try { await ghSaveConfigInner(btn); } finally { ghSaveBusy = false; btn.disabled = false; }
};
async function ghSaveConfigInner(btn) {
  const token = $('ghToken').value.trim();
  const owner = $('ghOwner').value.trim();
  const repo = $('ghRepo').value.trim();
  const deviceName = $('ghDeviceName').value.trim();
  let cur;
  try {
    cur = await getGithubBackupConfig();
  } catch (e) {
    showGhSavedTip('读取本地配置失败：' + ((e && e.message) || e), false);
    return;
  }
  if (!owner || !repo || !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    showGhSavedTip('Owner / Repo 只能含字母、数字、点、下划线、连字符，且不能为空', false);
    return;
  }
  if (!token && !cur.token) {
    showGhSavedTip('请填写 GitHub fine-grained PAT（只勾该仓库 Contents 读写）', false);
    return;
  }
  // 设备名会原样写进消息面板的 author 字段：超长会被写保护判成「无法无损保存」，
  // 导致该周消息无法编辑/删除。这里显式拒绝并告知，绝不静默截断（用户需要知道
  // 自己填的值被拒了）。输入框另有 maxlength 兜底，lib 侧 authorOf() 也会截断。
  if (deviceName.length > MAX_AUTHOR) {
    showGhSavedTip(`设备名最长 ${MAX_AUTHOR} 个字符（当前 ${deviceName.length} 个），请缩短后再保存`, false);
    return;
  }
  try {
    const realToken = token || cur.token;
    const check = await validateRepo(realToken, owner, repo);
    // 保存令牌只在校验通过后进行：仓库非私有 / 401 / 403 一律不落盘
    await saveGithubBackupConfig({
      token: realToken, owner, repo, deviceName, branch: check.defaultBranch,
    });
    // 配置保存后仍需七牛拉取成功才允许备份。这里主动拉一次（只拉不推），
    // 成功落 lastPullAt + 独立 githubBackupPullOkAt；失败不标戳、不阻塞保存。
    let pulled = false;
    const s = await getSettings();
    if (s.ak) {
      try {
        const st = await pullSync(s);
        if (st !== 'error') {
          pulled = await stampLastPullIfCurrent(s);
        }
      } catch (_) { /* 拉取异常按失败处理：不标戳 */ }
    }
    if (pulled) await markGithubPullOk();
    showGhSavedTip(pulled
      ? '配置已保存，拉取成功，可立即全量备份'
      : '配置已保存，但七牛拉取未成功，备份暂缓（打开笔记页会自动重试拉取）', true);
  } catch (e) {
    const kind = e && e.kind;
    const msg = kind === 'auth'
      ? '令牌失效或权限不足（401/403），请重新生成 fine-grained PAT（只勾该仓库 Contents 读写）'
      : kind === 'private'
        ? '该仓库不是私有仓库，已拒绝保存：明文笔记不能推到公开仓库'
        : kind === 'network'
          ? '校验失败：网络不可达，请稍后重试（配置未保存）'
          : '校验失败：' + ((e && e.message) || e);
    showGhSavedTip(msg, false);
  } finally {
    refreshGithubConfigForm(true); // 保存后强制回填并清令牌框
    renderGithubBackupStatus();
  }
}

// ===== 复制令牌（供 Muse 推送端使用）=====
// 设计约束（与 refreshGithubConfigForm 的注释同源，且更严格）：明文 PAT 一旦渲染
// 进 DOM（哪怕是 type=password 的 input、哪怕只是某个文本节点），就多了一个肩窥 /
// 截图 / 页面脚本误读的外泄面，而 settings.html 是纯静态页，令牌没有任何理由出现在
// 这里。因此本按钮只走一条路：点击瞬间从 storage 读出 → 直接写系统剪贴板 → 局部
// 变量立刻清空。全程不写 input.value、不写 textContent、不落盘、不发网络请求。
// 剪贴板是用户主动选择的交付方式：由用户自己在终端粘贴给 push_message.py --save-token。

// 降级复制：navigator.clipboard 不可用或被拒时用 execCommand。
// 临时 textarea 用完立刻 remove —— 留在 DOM 上就等于把令牌明文挂在页面上，
// 与上面的约束直接冲突；remove 之前先把 value 抹掉，避免元素脱离文档前的空窗。
function legacyCopyText(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-9999px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  let ok = false;
  try {
    ta.select();
    ta.setSelectionRange(0, text.length);
    ok = document.execCommand('copy');
  } catch (_) {
    ok = false;
  } finally {
    ta.value = '';
    ta.remove();
  }
  return ok;
}

let ghCopyBusy = false;
const ghCopyBtn = $('ghCopyToken');
// 老版本 HTML 可能没有这个按钮：缺元素时静默跳过，不让整个设置页初始化崩掉
if (ghCopyBtn) {
  ghCopyBtn.onclick = async () => {
    // 防连点：busy 标志与 disabled 必须在第一个 await 之前同步置位。
    // 若等到读完 storage 再置位，两次快速点击会双双通过守卫、复制两次
    // （实测踩过：guard 放在 await 之后时并发点击产生了 2 次写入）。
    if (ghCopyBusy) return;
    ghCopyBusy = true;
    ghCopyBtn.disabled = true;
    let t = '';
    let cfg = null;
    try {
      try {
        cfg = await getGithubBackupConfig();
      } catch (e) {
        showGhSavedTip('读取本地配置失败：' + ((e && e.message) || e), false);
        return;
      }
      if (!cfg || !cfg.token) {
        showGhSavedTip('尚未配置令牌，请先保存 GitHub 备份配置', false);
        return;
      }
      t = cfg.token;
      let ok = false;
      try {
        // 设置页是扩展页且有焦点，clipboard API 可用
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(t);
          ok = true;
        }
      } catch (_) {
        ok = false; // 权限被拒 / 非安全上下文 → 走 execCommand 降级
      }
      if (!ok) ok = legacyCopyText(t);
      showGhSavedTip(ok
        ? '令牌已复制到剪贴板（仅本次，不落盘）。请在终端运行：python push_message.py --save-token'
        : '复制失败：浏览器拒绝了剪贴板写入，请确认设置页处于前台并已获得焦点后重试', ok);
    } finally {
      // 令牌局部变量用完即弃：只丢弃引用，不就地改 cfg 对象本身——
      // 当前 lib 每次返回新对象所以怎么抹都安全，但若将来改成返回缓存引用，
      // 就地抹值会把内存里那份令牌擦掉，反而污染共享状态。
      t = '';
      cfg = null;
      ghCopyBusy = false;
      ghCopyBtn.disabled = false;
    }
  };
}

// 全量备份/导入/每日恢复互斥：并发会互相镜像中间态或交错合并
let dataBusy = false;
function setDataBusy(v) {
  dataBusy = v;
  for (const id of ['ghBackupNow', 'ghImportNow', 'dailyListBtn', 'dailyRestoreBtn', 'ghImportSafetyBtn']) {
    const el = $(id); if (el) el.disabled = v;
  }
}
$('ghBackupNow').onclick = async () => {
  if (dataBusy) return;
  setDataBusy(true); // busy 先置位，防双击双备份
  try { await ghBackupNowInner(); } finally { setDataBusy(false); }
};
async function ghBackupNowInner() {
  const btn = $('ghBackupNow');
  let cfg;
  try {
    cfg = await getGithubBackupConfig();
  } catch (e) {
    showGhBackupTip('读取本地配置失败：' + ((e && e.message) || e), false);
    return;
  }
  if (!cfg.token || !cfg.owner || !cfg.repo) {
    showGhBackupTip('请先保存 GitHub 备份配置', false);
    return;
  }
  btn.disabled = true;
  showGhBackupTip('正在拉取并全量备份，请勿关闭设置页…', true);
  try {
    // 手动按钮同样先 pullSync 成功再备份：没拉取过的浏览器本地视图不完整，
    // 此刻做全量镜像会漏笔记（与 ensurePulled / createSnapshot 同款闸门）。
    const s = await getSettings();
    const st = await pullSync(s);
    if (st === 'error') {
      showGhBackupTip('七牛拉取失败，已暂停备份（本地视图可能不完整）', false);
      return;
    }
    if (!(await stampLastPullIfCurrent(s))) {
      showGhBackupTip('七牛配置已变更，已暂停备份，请重新保存配置后再试', false);
      return;
    }
    await markGithubPullOk();
    const r = await requestFullBackup('manual');
    showGhBackupTip(r && r.ok
      ? (r.reason || '全量备份完成')
      : '备份失败：' + ((r && r.reason) || '未知原因'), !!(r && r.ok));
  } catch (e) {
    showGhBackupTip('备份失败：' + ((e && e.message) || e), false);
  } finally {
    renderGithubBackupStatus();
  }
}

// ===== GitHub 消息仓库（消息箱 · v0.6.0 只读拉取）=====
// 令牌复用上方备份配置，仓库独立：这里只存 owner/repo/branch，走独立 storage key，
// 绝不并入 settings（上方 saveSettings 是固定五字段整体覆盖）也不并入 githubBackup。
// 扩展对该仓库**只读**：保存时只做一次仓库元数据 GET 校验，永不写入。
function showMessagesTip(text, ok = true) {
  flashGhTip($('msgSavedTip'), text, ok);
}

let msgFormLoaded = null; // 上次回填值，判断用户是否正在编辑（与 GitHub 表单同口径）
async function refreshMessagesForm(force = false) {
  const owner = $('msgOwner');
  const repo = $('msgRepo');
  const branch = $('msgBranch');
  if (!owner || !repo || !branch) return;
  if (!force && msgFormLoaded) {
    const focused = [owner, repo, branch].includes(document.activeElement);
    const dirty = owner.value !== msgFormLoaded.owner
      || repo.value !== msgFormLoaded.repo
      || branch.value !== msgFormLoaded.branch;
    if (focused || dirty) return; // 正在输入时不许回填覆盖
  }
  let cfg;
  try { cfg = await getMessagesConfig(); } catch (_) { return; }
  owner.value = cfg.owner || '';
  repo.value = cfg.repo || '';
  branch.value = cfg.branch || '';
  msgFormLoaded = { owner: owner.value, repo: repo.value, branch: branch.value };
}

let msgSaveBusy = false;
$('msgSaveConfig').onclick = async () => {
  if (msgSaveBusy) return;
  msgSaveBusy = true; // busy 先置位，防双击并发
  const btn = $('msgSaveConfig');
  btn.disabled = true;
  try { await msgSaveConfigInner(btn); } finally { msgSaveBusy = false; btn.disabled = false; }
};
async function msgSaveConfigInner(btn) {
  const ownerInput = $('msgOwner').value.trim();
  const repo = $('msgRepo').value.trim();
  const branchInput = $('msgBranch').value.trim();
  let backup;
  try {
    backup = await getGithubBackupConfig();
  } catch (e) {
    showMessagesTip('读取本地配置失败：' + ((e && e.message) || e), false);
    return;
  }
  if (!backup.token) {
    showMessagesTip('请先在上方保存 GitHub 备份配置（消息仓库复用其 PAT）', false);
    return;
  }
  // Owner 留空 = 沿用备份仓库的 Owner；纯点号（. / ..）会被 URL 规范化吃掉一层路径
  const owner = ownerInput || backup.owner || '';
  const nameOk = (v) => /^[A-Za-z0-9_.-]+$/.test(v) && !/^\.+$/.test(v);
  if (!nameOk(owner) || !nameOk(repo)) {
    showMessagesTip('Owner / Repo 只能含字母、数字、点、下划线、连字符，不能为空或纯点号', false);
    return;
  }
  if (branchInput && !/^[A-Za-z0-9._/-]+$/.test(branchInput)) {
    showMessagesTip('分支名只能含字母、数字、点、下划线、连字符与斜杠', false);
    return;
  }
  try {
    const check = await validateMessagesRepo(backup.token, owner, repo);
    await saveMessagesConfig({ owner, repo, branch: branchInput || check.defaultBranch });
    showMessagesTip(`配置已保存（${check.fullName}，私有仓库，只读拉取）`, true);
  } catch (e) {
    const kind = e && e.kind;
    showMessagesTip(kind === 'auth'
      ? '令牌失效或未授权该仓库（401/403）：请确认 PAT 已勾选这个仓库的 Contents 读权限'
      : kind === 'private'
        ? '该仓库不是私有仓库，已拒绝保存'
        : kind === 'network'
          ? '校验失败：网络不可达，请稍后重试（配置未保存）'
          : '校验失败：' + ((e && e.message) || e), false);
  } finally {
    refreshMessagesForm(true); // 保存后强制回填
  }
}

// ===== GitHub 备份导入恢复 =====
$('ghImportNow').onclick = async () => {
  if (dataBusy) return;
  const tip = $('ghImportTip');
  if (!confirm('从 GitHub 备份仓库导入恢复？将先建安全快照，再合并（不覆盖本地较新内容）。')) return;
  setDataBusy(true); tip.hidden = false; tip.textContent = '导入中…';
  try {
    const r = await importFromGithubBackup();
    tip.textContent = r.ok ? `导入完成：新增 ${r.added}、更新 ${r.updated}、跳过 ${r.skipped}、原图 ${r.assets}` : ('导入失败：' + (r.reason || '未知原因'));
  } catch (e) { tip.textContent = '导入失败：' + ((e && e.message) || e); }
  finally { setDataBusy(false); }
};

// 导入前本地安全备份恢复入口：githubImportSafetyBackup 此前只写不读，
// 导入出问题时用户在 UI 里找不到这份备份
$('ghImportSafetyBtn').onclick = async () => {
  if (dataBusy) return;
  const tip = $('ghImportTip');
  let bak = null;
  try { bak = (await chrome.storage.local.get('githubImportSafetyBackup')).githubImportSafetyBackup; } catch (_) { /* 读不到按无备份 */ }
  if (!bak || !bak.notes || !Object.keys(bak.notes).length) {
    tip.hidden = false; tip.textContent = '没有导入前本地安全备份'; return;
  }
  const n = Object.keys(bak.notes).length;
  if (!confirm(`恢复导入前安全备份（${absTime(bak.at || 0)}，${n} 篇）？将以备份版为准合并回本地，导入后的改动可能被覆盖。`)) return;
  setDataBusy(true); tip.hidden = false; tip.textContent = '恢复中…';
  try {
    // updatedAt 推到现在，确保备份版在合并中胜出（真正的回滚语义）
    const now = Date.now();
    const notes = {};
    for (const [id, note] of Object.entries(bak.notes)) {
      if (note && typeof note === 'object') notes[id] = { ...note, updatedAt: now };
    }
    await writeNotesMerged(notes);
    tip.textContent = `已恢复导入前安全备份（${Object.keys(notes).length} 篇），打开笔记页查看`;
  } catch (e) { tip.textContent = '恢复失败：' + ((e && e.message) || e); }
  finally { setDataBusy(false); }
};

// 清除七牛密钥：显式写空 ak/sk 停用同步（留空保存=保留旧值，无此入口同步关不掉）
$('clearQiniuKeys').onclick = async () => {
  if (saveSettingsBusy) return;
  if (!confirm('清除七牛 AK/SK 并停用云同步？本地笔记保留，云端数据不动。')) return;
  saveSettingsBusy = true;
  try {
    const prev = await getSettings();
    await saveSettings({ ...prev, ak: '', sk: '' });
    $('ak').value = ''; $('ak').placeholder = 'AccessKey';
    $('sk').value = ''; $('sk').placeholder = 'SecretKey';
    const tip = $('saved');
    tip.textContent = '已清除密钥，云同步已停用';
    tip.style.color = '';
    tip.hidden = false;
    clearTimeout(tip._hideTimer);
    tip._hideTimer = setTimeout(() => (tip.hidden = true), 3000);
    refreshSnapshots();
  } catch (e) {
    const tip = $('saved');
    tip.textContent = '清除失败：' + ((e && e.message) || e);
    tip.style.color = '#A32D2D'; tip.hidden = false;
  } finally { saveSettingsBusy = false; }
};

// ===== 每日备份恢复（七牛 backups/<日期>.json）=====
$('dailyListBtn').onclick = async () => {
  if (dataBusy) return;
  setDataBusy(true);
  const tip = $('dailyTip'); tip.hidden = false; tip.textContent = '列举中…';
  try {
    const s = await getSettings();
    const list = await listDailyBackups(s);
    const sel = $('dailySel'); sel.innerHTML = '';
    for (const b of list) { const o = document.createElement('option'); o.value = b.date; o.textContent = b.date; sel.appendChild(o); }
    $('dailyRestoreBtn').disabled = !list.length;
    tip.textContent = list.length ? `共 ${list.length} 份每日备份` : '暂无每日备份';
  } catch (e) { tip.textContent = '列举失败：' + ((e && e.message) || e); }
  finally { setDataBusy(false); if (!$('dailySel').options.length) $('dailyRestoreBtn').disabled = true; }
};
$('dailyRestoreBtn').onclick = async () => {
  if (dataBusy) return;
  const date = $('dailySel').value; const tip = $('dailyTip');
  if (!date || !confirm(`恢复 ${date} 的每日备份？将先建安全快照，再合并恢复（不删除备份外笔记）。`)) return;
  setDataBusy(true);
  tip.hidden = false; tip.textContent = '恢复中…';
  try {
    const s = await getSettings();
    const r = await restoreDailyBackup(s, date);
    tip.textContent = `恢复完成：共 ${r.total} 篇，变更 ${r.changed} 篇`;
    refreshSnapshots();
  } catch (e) { tip.textContent = '恢复失败：' + ((e && e.message) || e); }
  finally { setDataBusy(false); }
};
