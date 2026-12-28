import {
  getNote, getNotes, getSettings, onNotesChanged, writeNotesMerged,
} from '../lib/storage.js';
import { Editor, sanitizeContent, NOTE_IMG_STYLE } from '../lib/editor.js';
import { scheduleSync, pullSync, pushAll, readSyncStatus, recordChange, fetchChangelog, maybeBackup, listSnapshots, rollbackTo, addPendingSnapshot, markLastPull } from '../lib/sync.js';
import { markGithubPullOk, requestFullBackup } from '../lib/github-backup.js';
import {
  readInboxState, writeInboxState, pullInboxMessages, buildMessageBlockHtml,
  scanTombstones, filterNewItems, mergeInNoteIds, INBOX_NOTE_TITLE,
  markSupersededInHtml, captureSelectionOffsets, restoreSelectionOffsets,
} from '../lib/messages.js';
import {
  parseInboxEntries, htmlToLines, renderInboxEntries, renderInboxChips, summarizeInbox,
  replaceMessageBlockContent, removeMessageBlock,
} from '../lib/inbox-view.js';
import {
  REG_NOTE_TITLE, readRegState, writeRegState, parseRegisterRecords,
  upsertRegisterRecordBlock, removeRegisterRecordBlock, validateRegDraft,
  defaultRegisterAddress, newRegisterRecordId, formatRegisterTime, addRegTombstone,
} from '../lib/register-records.js';
import { renderRecordsView } from '../lib/register-view.js';
import { jsonBlockHtml, codeBlockHtml } from '../lib/codeblock.js';

const $ = (id) => document.getElementById(id);

// 绑定点击：元素缺失时打警告而不是抛异常。
// 历史事故：旧版 main.js 仍绑定已删除的 #menuMax，配新版 main.html 时
// null.onclick 直接抛异常，整个模块中断、UI 完全不初始化且无有效报错线索
function onClick(id, fn) {
  const el = $(id);
  if (el) el.onclick = fn;
  else console.warn('[browser-note] 绑定点击失败，元素不存在:', id);
}

const editor = new Editor($('editor'));

// popup 小窗 vs 独立大窗（?mode=window）
const isStandalone = new URLSearchParams(location.search).get('mode') === 'window';
if (isStandalone) document.body.classList.add('standalone');

let currentId = null;
let currentNote = null;   // 当前笔记的内存副本，避免保存前再发一次异步 get（减少关闭竞态）
let settings = null;
let notesCache = {};       // 全部笔记的内存副本，作为渲染与保存的权威来源
let recordsOpen = false;   // 注册记录面板是否打开（原文章面板位置）
let regNoteId = '';        // 注册记录隐藏笔记 id 的内存镜像（registerRecords.noteId）
let inboxNoteId = '';      // 消息箱笔记 id 的内存镜像（来自 messageInbox.noteId，让 renderList 保持同步）
let inboxOpen = false;     // 是否处于消息折叠列表视图（#inboxPane 可见；#editor 与工具栏隐藏）
const inboxExpanded = new Set(); // 折叠列表展开态按 msg id 记忆，拉取刷新后保留
let inboxEditingId = '';   // 就地编辑中的 msg id（空串表示无编辑态）
let inboxDraft = null;     // 编辑草稿 HTML（仅内存）：筛选/折叠把编辑行暂时隐藏也不丢输入
let inboxDeleteConfirmId = ''; // 行内二次确认中的 msg id（空串表示无）
let inboxDeleteTimer = 0;      // 确认态自动还原定时器（4 秒）
// 消息详情内的登记表单状态（仅内存，不写进消息正文）
let inboxRegFormId = '';
let inboxRegDraft = { address: '', method: '' };
let inboxRegError = '';
// 注册记录面板状态（仅内存）
let recordFilter = '全部';
let recordEditingId = '';
let recordEditDraft = null;
let recordEditError = '';
let recordDeleteConfirmId = '';
let recordDeleteTimer = 0;
// 分组筛选（仅内存）：分类只作筛选与徽标，不写进笔记，也不改编辑/删除定位
let inboxGroupFilter = '全部';
let inboxSubFilter = '全部';

// ===== 左侧笔记目录：左键长按删除 =====
// 交互：在目录条目上按住左键 ≥ NOTE_LONG_PRESS_MS → 条目进入红色「删」确认态，
// 4 秒内再点一次该条目才真正删除（与消息/记录的行内二次确认一致，防误触）；
// 提前松手、拖动、窗口失焦时取消；不用固定的点击冷却期，否则会吞掉快速确认。
const NOTE_LONG_PRESS_MS = 600;
const NOTE_LONG_PRESS_MOVE_PX = 8;
const NOTE_DELETE_CONFIRM_MS = 4000;
let noteDeleteConfirmId = '';
let noteDeleteTimer = 0;
let notePress = null;
let suppressNoteClick = false;
let deletingNoteId = '';
let newNoteBusy = false;    // 新建防双击/防与 selectNote 并发抢视图
let rollbackBusy = false;   // 回退全局忙碌：防多个回退并发交错
let saveBtnBusy = false;    // 保存按钮防连点并发 pushAll
let menuRefreshBusy = false; // 菜单刷新防与自动拉取并发

// 无普通笔记的空状态：禁用标题/编辑区，避免用户往无主编辑区输入后静默丢失；
// 点「+」新建或选中任意笔记时恢复可编辑
function setEmptyState(empty) {
  $('title').disabled = !!empty;
  editor.el.contentEditable = empty ? 'false' : 'true';
  if (empty) {
    $('title').value = '';
    editor.load('暂无笔记，点左上角 + 新建');
  }
}

function clearNoteDeleteConfirm() {
  clearTimeout(noteDeleteTimer);
  noteDeleteConfirmId = '';
}

function endNotePress() {
  if (notePress) clearTimeout(notePress.timer);
  notePress = null;
}

function cancelNoteGesture() {
  if (!notePress && !noteDeleteConfirmId) return;
  suppressNoteClick = !!notePress;
  endNotePress();
  clearNoteDeleteConfirm();
  renderList($('search').value);
}

function beginNoteLongPress(id, e) {
  if (e.button !== 0 || deletingNoteId) return;
  // 避免编辑器 blur 保存导致按下与松手之间的目录节点被替换。
  e.preventDefault();
  endNotePress();
  suppressNoteClick = false;
  const timer = setTimeout(() => {
    const n = notesCache[id];
    if (!n || n.deleted || isInboxNote(n) || isRegNote(n)) return;
    suppressNoteClick = true; // 同一次按压的松手不能充当确认，下一次按下立即解除
    clearNoteDeleteConfirm();
    noteDeleteConfirmId = id;
    noteDeleteTimer = setTimeout(cancelNoteGesture, NOTE_DELETE_CONFIRM_MS);
    renderList($('search').value);
  }, NOTE_LONG_PRESS_MS);
  notePress = { x: e.clientX, y: e.clientY, timer };
}

document.addEventListener('mouseup', () => {
  endNotePress();
  // 鼠标松手生成的 click 与 mouseup 在同一轮事件中；不影响后续独立点击。
  if (suppressNoteClick) setTimeout(() => { suppressNoteClick = false; }, 0);
});
document.addEventListener('mousemove', (e) => {
  if (notePress && Math.hypot(e.clientX - notePress.x, e.clientY - notePress.y) > NOTE_LONG_PRESS_MOVE_PX) {
    cancelNoteGesture();
  }
});
window.addEventListener('blur', cancelNoteGesture);
document.addEventListener('mouseleave', cancelNoteGesture);

// 切入/切出消息折叠视图：独立展示层显隐，绝不把折叠态写进笔记 HTML。
function setInboxView(open) {
  inboxOpen = !!open;
  const pane = $('inboxPane');
  const ed = $('editor');
  const bar = $('toolbar');
  if (pane) pane.hidden = !inboxOpen;
  if (ed) ed.hidden = inboxOpen;
  // v0.6.9 精简单视图：消息视图下整条工具栏隐藏（返回/搜索/保存/文章/菜单均不显示）
  if (bar) bar.hidden = inboxOpen;
  if (inboxOpen) {
    $('menu').hidden = true;
    $('menuLogPanel').hidden = true;
    renderInboxView();
  } else {
    inboxEditingId = '';
    inboxDraft = null;
    resetInboxRegForm();
  }
  // 离开消息视图时一并清掉删除确认态
  clearTimeout(inboxDeleteTimer);
  inboxDeleteTimer = 0;
  inboxDeleteConfirmId = '';
}

// 消息箱笔记判定：以状态里的 noteId 为唯一权威，避免仅凭标题误隐藏用户自建的同名笔记。
// 仅当状态尚无 noteId 时，才用「专用标题 + 消息标记行」兜底识别旧版遗留消息箱。
// v0.7.5（走查第 8 条）：noteId 命中的笔记还必须「看起来像消息箱」（专用标题或含
// 消息标记），状态损坏/笔记被改作他用时不再把一篇普通笔记当成消息箱隐藏掉。
function looksLikeInboxNote(n) {
  if (!n || n.deleted) return false;
  if ((n.title || '') === INBOX_NOTE_TITLE) return true;
  return /<!--\s*msg:/.test(n.content || '');
}

function isInboxNote(n) {
  if (!looksLikeInboxNote(n)) return false;
  if (inboxNoteId) return n.id === inboxNoteId;
  return (n.title || '') === INBOX_NOTE_TITLE && /<!--\s*msg:/.test(n.content || '');
}

function syncInboxNoteId(state) {
  inboxNoteId = (state && typeof state.noteId === 'string') ? state.noteId : '';
}

// 注册记录隐藏笔记判定：以状态里的 noteId 为权威；状态缺失/失效时按「专用标题 + 注册标记」
// 兜底（同步/备份把笔记拉到新浏览器时，registerRecords 状态键不在 notes 里）。
function isRegNote(n) {
  if (!n || n.deleted) return false;
  if (regNoteId && notesCache[regNoteId]) return n.id === regNoteId;
  return (n.title || '') === REG_NOTE_TITLE && /<!--\s*reg:/.test(n.content || '');
}

function syncRegNoteId(state) {
  regNoteId = (state && typeof state.noteId === 'string') ? state.noteId : '';
}

function findRegNote() {
  if (regNoteId && notesCache[regNoteId] && !notesCache[regNoteId].deleted) return notesCache[regNoteId];
  for (const n of Object.values(notesCache)) {
    if (n && !n.deleted && (n.title || '') === REG_NOTE_TITLE && /<!--\s*reg:/.test(n.content || '')) {
      regNoteId = n.id;
      return n;
    }
  }
  return null;
}

function findInboxNote() {
  if (inboxNoteId && notesCache[inboxNoteId] && looksLikeInboxNote(notesCache[inboxNoteId])) return notesCache[inboxNoteId];
  for (const n of Object.values(notesCache)) {
    if (n && !n.deleted && (n.title || '') === INBOX_NOTE_TITLE && /<!--\s*msg:/.test(n.content || '')) {
      inboxNoteId = n.id;
      return n;
    }
  }
  return null;
}

function currentRegisterRecords() {
  const note = findRegNote();
  return note ? parseRegisterRecords(note.content || '') : [];
}

function updateRegBadge() {
  const btn = $('regBtn');
  if (!btn) return;
  const n = currentRegisterRecords().length;
  const badge = $('regCount');
  if (badge) {
    badge.hidden = n === 0;
    badge.textContent = n > 99 ? '99+' : String(n);
  }
  btn.title = n > 0 ? '注册记录（' + n + ' 条）' : '注册记录';
}

function uid() {
  return 'n_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

async function loadSettings() {
  settings = await getSettings();
}

// 仅内存：本轮推送在途。scheduleSync 触发时 statusCb('syncing') 会置位，
// 终态回调清零；切换笔记时据此保持"同步中"，但不持久化为"已同步"
let syncInFlight = false;

function setStatus(s, msg) {
  // 兼容两套调用：老 statusCb('synced'/'error', msg) 字符串，以及
  // readSyncStatus 返回的 { key, msg } 对象
  const objectForm = s && typeof s === 'object';
  const key = objectForm ? (s.key || 'local') : s;
  const detail = objectForm ? (s.msg || '') : (msg || '');
  syncInFlight = key === 'syncing';
  const map = { local: '仅本地', syncing: '同步中…', synced: '已同步', pending: '待同步', error: '同步失败' };
  const el = $('status');
  if (!el) return;
  el.textContent = map[key] || key;
  el.className = 'status ' + key;
  el.title = (key === 'error' || key === 'pending') && detail ? detail : '';
}

function fmtTime(ts) {
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

// 绝对时间 / 相对时间（回退快照列表用，与设置页「数据回退」卡片同款文案）
function absTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function relTime(ts) {
  const diff = Date.now() - ts;
  if (diff < 60e3) return '刚刚';
  if (diff < 3600e3) return Math.floor(diff / 60e3) + ' 分钟前';
  if (diff < 86400e3) return Math.floor(diff / 3600e3) + ' 小时前';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function renderList(filter = '') {
  // 按创建时间升序编号（由远到近）：最久创建的笔记排第一（编号 1），最新创建的排在末尾。
  // 每条笔记的编号只按创建时间固定——编辑/保存内容不得引起列表重排。
  // 历史事故：此前按 updatedAt 排序 + 每次按键重渲染，正在编辑的笔记会瞬间跳到 1 号位，
  // 用户感知"在 3 号输入的内容跑到 1 号，序号和内容对不上"
  // （因此 persist() 里特意不做重排，见其注释；本比较器只认 createdAt，
  //  updatedAt 仅在 createdAt 缺失时兜底，绝不参与主动排序）
  // 列表角标内容：默认显示创建序号 1,2,3…；笔记有标题（去空白后非空）时，
  // 用标题的第一个字替换序号——目录一眼可辨，无标题才回落数字
  const notes = Object.values(notesCache).filter((n) => !n.deleted)
    .sort((a, b) => (a.createdAt || a.updatedAt || 0) - (b.createdAt || b.updatedAt || 0)
      || (a.updatedAt || 0) - (b.updatedAt || 0));
  const f = filter.trim().toLowerCase();
  // 序号必须先基于「未排除消息箱的完整排序列表」计算，再过滤掉消息箱与搜索不匹配项。
  // 历史事故：先过滤再编号会让普通笔记的创建序号整体偏移，正文与角标对不上。
  // 消息箱只从 #msgBtn 进入，既不出现在页签列表，也不出现在搜索结果里。
  const items = notes
    .map((n, i) => ({ n, index: i }))
    .filter(({ n }) => !isInboxNote(n) && !isRegNote(n) && (!f || (n.title || '').toLowerCase().includes(f)));
  const list = $('noteList');
  list.innerHTML = '';
  items.forEach(({ n, index }) => {
    const div = document.createElement('div');
    const confirming = noteDeleteConfirmId === n.id;
    div.className = 'note-item' + (n.id === currentId ? ' active' : '') + (confirming ? ' del-confirm' : '');
    div.dataset.noteId = n.id;
    // Array.from 取首个码点：emoji 等代理对字符不会被切成半个；纯空白标题按无标题处理
    const head = (n.title || '').trim();
    div.textContent = confirming ? '删' : (head ? Array.from(head)[0] : String(index + 1));
    div.title = confirming
      ? '再点一次删除《' + (head || '(无标题)') + '》\n4 秒后自动取消'
      : (head || '(无标题)') + ' · ' + fmtTime(n.updatedAt) + '\n长按左键可删除';
    div.onmousedown = (e) => beginNoteLongPress(n.id, e);
    div.onclick = (e) => {
      if (e.button !== 0 || !div.isConnected || deletingNoteId || suppressNoteClick) return;
      if (confirming && noteDeleteConfirmId === n.id) {
        void deleteNoteById(n.id);
        return;
      }
      if (noteDeleteConfirmId) clearNoteDeleteConfirm();
      if (currentId === n.id) {
        if (recordsOpen) closeRecords();
        renderList($('search').value); // 不重载当前笔记，否则会覆盖防抖中的输入
        return;
      }
      void selectNote(n.id);
    };
    list.appendChild(div);
  });
  updateRegBadge();
}

// 切换序号（v0.7.4，走查第 3 条）：selectNote 内有 await（persist / getNote），
// 期间用户可能又点了另一篇笔记。每次进入自增，await 后序号不一致即放弃本次切换，
// 避免较早的请求晚返回时把编辑区/currentId 改回旧目标（快速连点或异步取笔记时串文）。
let selectSeq = 0;

async function selectNote(id) {
  const seq = ++selectSeq;
  // 切换前先把旧笔记的未保存修改落盘（防抖定时器可能还没到时间），
  // 否则旧笔记的最近输入会丢——用户感知"刚输入的内容不见了"
  if (currentId && currentNote && currentId !== id) {
    try { await persist(); } catch (e) { setStatus('error', '保存失败：' + (e.message || e)); }
  }
  if (seq !== selectSeq) return;
  // 点左侧页签离开消息视图 → 恢复编辑区显示；消息视图本身由下方 setInboxView(true) 接管
  if (inboxOpen && id !== inboxNoteId) setInboxView(false);
  if (recordsOpen) closeRecords();
  if (noteDeleteConfirmId) clearNoteDeleteConfirm();
  let note = notesCache[id] || null;
  if (!note) {
    // 目标不在内存缓存（跨窗口新建/存储刚被替换）才需要异步取。
    // 此 await 期间绝不改 currentId：编辑区里仍是旧笔记，用户此时输入/persist
    // 必须继续写回旧笔记，而不是把旧正文写进目标笔记。
    try { note = await getNote(id); } catch (_) { note = null; }
    if (seq !== selectSeq) return;
    // 取笔记期间旧笔记可能又有未保存输入（防抖计时中）：先落回旧笔记，再执行切换
    if (persistTimer) {
      try { await persist(); } catch (e) { setStatus('error', '保存失败：' + (e.message || e)); }
      if (seq !== selectSeq) return;
    }
  }
  if (!note) { renderList($('search').value); return; }
  currentId = id;
  currentNote = note;
  setEmptyState(false);
  {
    $('title').value = currentNote.title || '';
    const raw = currentNote.content || '';
    const clean = sanitizeContent(raw, { thumbImg: true });
    editor.load(clean);
    // 内容被清洗过（含浮层/破图）→ 立刻把干净版本写回本地+云端
    if (clean !== raw) {
      currentNote.content = clean;
      currentNote.updatedAt = Date.now();
      notesCache[currentId] = currentNote;
      // v0.7.5（走查第 2 条）：整表写一律走合并写入，不再用内存旧快照覆盖其他窗口的改动
      notesCache = await writeNotesMerged(notesCache);
      if (seq !== selectSeq) return;
      if (settings && settings.ak) scheduleSync(currentId, settings, setStatus);
    }
    // 历史假阳性：此处曾无条件 setStatus(settings && settings.ak ? 'synced' : 'local')，
    // 只要配了 AK 就绿灯，哪怕从未推送 / 推送失败 / 本地有新改动。
    // 改为只读判定持久化戳：七牛笔记 + 索引全链路成功后才可能显示"已同步"
    setStatus(await readSyncStatus(settings, { syncing: syncInFlight }));
    if (seq !== selectSeq) return;
    if (isInboxNote(currentNote)) setInboxView(true);
  }
  renderList($('search').value);
}

function blankNote(now) {
  return { id: uid(), title: '', content: '', createdAt: now, updatedAt: now, deleted: false };
}

async function newNote() {
  if (newNoteBusy) return;
  newNoteBusy = true;
  try {
  // 取消在途的 selectNote，避免它晚返回把用户从新笔记拽回旧目标
  selectSeq++;
  // 同上：新建前先保存旧笔记，防止防抖窗口内的输入丢失
  if (currentId && currentNote) {
    try { await persist(); } catch (e) { setStatus('error', '保存失败：' + (e.message || e)); }
  }
  if (recordsOpen) closeRecords();
  if (noteDeleteConfirmId) clearNoteDeleteConfirm();
  setInboxView(false);
  const now = Date.now();
  const note = blankNote(now);
  const id = note.id;
  notesCache[id] = note;
  currentId = id;
  currentNote = note;
  setEmptyState(false);
  $('title').value = '';
  editor.load('');
  // 清空搜索词：否则空标题新笔记被过滤掉，目录里看不到当前笔记
  $('search').value = '';
  renderList('');
  $('title').focus();
  // 立即落盘（合并写入：保留其他窗口刚写入的条目）
  notesCache = await writeNotesMerged(notesCache);
  if (settings && settings.ak) {
    try {
      await recordChange(settings, { t: now, id, title: '(新建)', action: '创建' });
    } catch (_) { /* 变更记录失败不影响新建 */ }
  }
  } finally {
    newNoteBusy = false;
  }
}

function latestOrdinaryNote(notes) {
  return Object.values(notes)
    .filter((n) => n && !n.deleted && !isInboxNote(n) && !isRegNote(n))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
}

// 删除一篇可见笔记（目录长按确认后调用）：不物理删除，改打 deleted 墓碑写回存储，
// 随七牛同步/实时快照传播（LWW 让其他浏览器跟随删除，避免云端旧副本复活）。
// 删除当前笔记时自动切到最近编辑的其他普通笔记；一篇不剩则新建空白笔记。
async function deleteNoteById(id) {
  const prev = notesCache[id];
  if (deletingNoteId || noteDeleteConfirmId !== id || !prev || prev.deleted) return false;
  if (isInboxNote(prev) || isRegNote(prev)) return false;
  clearNoteDeleteConfirm();
  endNotePress();
  const now = Math.max(Date.now(), (Number(prev.updatedAt) || 0) + 1);
  const next = { ...notesCache, [id]: { id, title: '', content: '', deleted: true, updatedAt: now } };
  const fallback = latestOrdinaryNote(next);
  // 补空白笔记和删除共用一次写入，配额不足时两者都不生效。
  const blank = fallback ? null : blankNote(now);
  if (blank) next[blank.id] = blank;
  const resumeDraft = currentId === id && !!persistTimer;
  if (resumeDraft) { clearTimeout(persistTimer); persistTimer = null; }
  deletingNoteId = id;
  try {
    // v0.7.5（走查第 2 条）：合并写入——删除墓碑按 updatedAt(now) 胜出，同时保留
    // 其他窗口在此期间新建/更新的条目，不会用本窗口的旧快照把它们整表抹掉
    const merged = await writeNotesMerged(next);
    // 兼容 storage 事件在 set 返回之前或之后送达。
    if (notesCache[id] === prev || notesCache[id]?.deleted) notesCache = merged;
  } catch (e) {
    if (resumeDraft && currentId === id) schedulePersist();
    renderList($('search').value);
    setStatus('error', '删除失败：' + (e.message || e));
    return false;
  } finally {
    deletingNoteId = '';
  }
  scheduleSync(id, settings, setStatus);
  if (blank) scheduleSync(blank.id, settings, setStatus);
  if (currentId === id) {
    // 先断开旧引用，否则 selectNote 会把旧编辑区写回刚删除的笔记。
    currentId = currentNote = null;
    try {
      await selectNote((fallback || blank).id);
      if (blank) $('title').focus();
    } catch (e) {
      renderList($('search').value);
      setStatus('error', '笔记已删除，切换失败：' + (e.message || e));
    }
  } else {
    renderList($('search').value);
  }
  if (settings && settings.ak) {
    try {
      await recordChange(settings, { t: now, id, title: (prev.title || '').trim() || '(无标题)', action: '删除' });
    } catch (e) {
      console.warn('[browser-note] 笔记已删除，变更记录写入失败', e.message || e);
    }
  }
  return true;
}

// 防抖保存：停输 500ms 才落盘（此前每次按键都整表写存储 + 重排列表，既卡又乱）
let persistTimer = null;
function schedulePersist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persist().catch((e) => setStatus('error', '保存失败：' + (e.message || e)));
  }, 500);
}

// 编辑区内容转可保存内容：图片失败占位是纯展示层，绝不能存进正文；
// 原图节点被隐藏保留在 DOM 里，这里剥掉占位并恢复原图样式再序列化
function editorContentForSave() {
  if (!editor.el.querySelector('.img-fallback')) return editor.getContent();
  const clone = editor.el.cloneNode(true);
  clone.querySelectorAll('.img-fallback').forEach((el) => el.remove());
  clone.querySelectorAll('img[data-fallback-shown]').forEach((img) => {
    img.removeAttribute('data-fallback-shown');
    const prev = img.getAttribute('data-prev-display');
    img.removeAttribute('data-prev-display');
    if (prev) img.style.display = prev; else img.style.removeProperty('display');
    if (!img.getAttribute('style')) img.removeAttribute('style');
  });
  return clone.innerHTML;
}

async function persist(force = false) {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  if (!currentId || !currentNote || currentNote.deleted || notesCache[currentId]?.deleted) return false;
  // 整表保存不能越过未完成的删除写入，否则会用旧列表覆盖删除标记。
  if (deletingNoteId) { schedulePersist(); return false; }
  // 消息折叠视图下 #editor 隐藏、不承载权威内容；禁止整表写把消息箱覆盖成旧/空内容
  if (inboxOpen) return false;
  const nextTitle = $('title').value;
  const nextContent = editorContentForSave();
  // v0.7.3：没有实际改动的保存直接返回——不刷新 updatedAt、不整表写、不触发同步。
  // 历史问题：blur / 切笔记 / 刷新 / 关窗都会调用 persist()，旧版无条件把 updatedAt
  // 顶到当前时间 → 本机没编辑也比云端新 → 切回窗口 autoPullOnFocus 的 LWW
  // 永远拿不到另一台浏览器刚推上来的更新。
  if (!force && nextTitle === (currentNote.title || '') && nextContent === (currentNote.content || '')) return false;
  currentNote.title = nextTitle;
  currentNote.content = nextContent;
  currentNote.updatedAt = Date.now();
  notesCache[currentId] = currentNote;
  // 整表写入走 storage.js 的串行合并入口（v0.7.5，走查第 2 条）：本窗口编辑（updatedAt
  // 最新）覆盖存储里的同 id 旧版，同时保留其他窗口新增/更新的条目，不再用旧快照整表覆盖
  notesCache = await writeNotesMerged(notesCache);
  if (settings && settings.ak) scheduleSync(currentId, settings, setStatus);
  return true; // 供保存按钮判断是否真有改动，避免无改动也记假变更
  // 不在这里重排列表：编号按创建时间固定，输入过程中重渲染只会让编号无谓跳动
}

// 自动保存：停输 500ms 落本地 + 触发异步同步（最终态）
editor.onChange(schedulePersist);
$('title').addEventListener('input', schedulePersist);
// 非 await 的 persist 统一走这里：保存失败要提示，不能变成未处理 rejection
function persistSafe(force = false) {
  persist(force).catch((e) => setStatus('error', '保存失败：' + (e.message || e)));
}
$('editor').addEventListener('blur', persistSafe);
// 通知后台 SW 立即补推（安全封装）。
// 历史事故：扩展重载/更新后，残留旧页面的 chrome.runtime 已失效（Extension
// context invalidated），此时 sendMessage 是【同步】抛异常——链上的 .catch(())
// 根本来不及挂上，变成 Uncaught Error（chrome://extensions 错误页可见）。
// 双保险：先探 chrome.runtime.id（失效后为 undefined），再整体 try/catch 兜底
function flushSyncSafe() {
  try {
    if (settings && settings.ak && chrome.runtime && chrome.runtime.id) {
      const p = chrome.runtime.sendMessage({ type: 'flush-sync' });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  } catch (_) { /* 上下文已失效：旧页面正在关闭，静默忽略 */ }
}

// ===== 切回窗口自动拉取云端最新内容（v0.5.26）=====
// 跨浏览器不直连：A 改完推七牛，B 要看到必须拉。此前只有「打开窗口时」和
// 「菜单手动刷新」两个拉取点，B 窗口一直开着就永远看不到 A 的改动——用户
// 2026-11-27 报告的场景。这里在窗口重新获得焦点/由隐藏转可见时补一次拉取。
// 四道护栏：
//   1) windowWasAway：只在「真正离开又回来」时触发；页面首次加载不拉
//      （启动 IIFE 已经拉过，避免重复请求及与启动拉取竞态）
//   2) autoPullBusy + 1.5s 节流：blur/focus 与 visibilitychange 常在同一次
//      窗口切换里都触发，必须去重，否则一次切回打两轮云端请求
//   3) 拉取前先落盘未保存编辑：否则 pullSync 替换 notesCache 后，下一次
//      persist 会用旧的 currentNote 把刚拉下来的新内容覆写回去（编辑区与
//      内存副本分裂）。persist 推本地 updatedAt 到当前，LWW 天然裁决谁生效
//   4) 远端不可达静默返回：本地优先，拉取失败绝不打断正在编辑的用户
let windowWasAway = false;
let autoPullBusy = false;
let lastAutoPullAt = 0;
const AUTO_PULL_MIN_GAP = 1500;

// 拉取后统一刷新：更新缓存/列表，当前笔记有新版则重载编辑区。
// 菜单手动刷新与切回窗口自动拉取共用，避免手动刷新后编辑区仍是旧正文反盖新版
async function reloadAfterPull(beforeAt) {
  notesCache = await getNotes();
  renderList($('search').value);
  const cur = currentId && notesCache[currentId];
  if (cur && !cur.deleted && cur.updatedAt !== beforeAt) {
    await selectNote(currentId);
  }
}

async function autoPullOnFocus() {
  if (!settings || !settings.ak) return;             // 仅本地模式：无云端可拉
  if (autoPullBusy) return;
  const now = Date.now();
  if (now - lastAutoPullAt < AUTO_PULL_MIN_GAP) return;
  autoPullBusy = true;
  lastAutoPullAt = now;
  try {
    if (persistTimer) await persist();                // 先落盘，保住本地未保存编辑
    const beforeAt = currentId && notesCache[currentId] ? notesCache[currentId].updatedAt : 0;
    const st = await pullSync(settings);              // LWW：仅覆盖 updatedAt 更新的笔记
    if (st === 'error') {
      // 拉取失败立即反映到徽标（pullSync 已落连接失败戳）：不再等下一次
      // 编辑/切换笔记才从戳里读出来。本地优先，仍不打断正在编辑的用户
      setStatus(await readSyncStatus(settings, { syncing: syncInFlight }));
      return;
    }
    await reloadAfterPull(beforeAt);
  } catch (_) { /* 拉取异常不影响本地使用 */ }
  finally { autoPullBusy = false; }
}

// 弹窗关闭/隐藏时补一次保存，并通知后台 SW 立即补推（防抖定时器随弹窗关闭会死掉）。
// persist 的存储写入同样可能因上下文失效被拒，卸载路径上静默吞掉，不产生未处理 rejection
window.addEventListener('pagehide', () => { persist().catch(() => {}); flushSyncSafe(); });
window.addEventListener('blur', () => {
  windowWasAway = true;
  // v0.7.5（走查第 10 条）：窗口失焦（如切到设置页点「回退」）时把防抖中的草稿落盘，
  // 避免另一个上下文的回退安全网快照拿不到最新输入、或回退后被旧草稿覆盖
  persist().catch(() => {});
});
window.addEventListener('focus', () => {
  if (windowWasAway) {
    windowWasAway = false;
    void autoPullOnFocus();
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    windowWasAway = true;
    persist().catch(() => {}); flushSyncSafe();
  } else if (windowWasAway) {
    windowWasAway = false;
    void autoPullOnFocus();
  }
});

// 粘贴图片：行内只存"缩略图"（最长边 PASTE_THUMB_EDGE），原图（最长边 PASTE_MAX_EDGE）
// 单独存入 chrome.storage.local 的 img:<id> 键，点击图片时再懒加载显示。
// 好处：笔记正文（含同步载荷/内存渲染）保持轻量；原图按需加载，点开即清晰。
const PASTE_THUMB_EDGE = 640;
const PASTE_MAX_EDGE = 1600;

// 粘贴：一律由我们接管。外来 HTML 必经 sanitizeContent 白名单清洗
// （浮层/脚本/外链卡片拦掉），但保留字体样式（加粗/斜体/颜色/字号等）
$('editor').addEventListener('paste', async (e) => {
  e.preventDefault();
  // v0.7.4（走查第 3 条）：粘贴开始时绑定目标笔记。图片要经过两次异步压缩（FileReader +
  // Image 解码 + canvas），期间用户可能切换笔记；不绑定的话图片会插进/存到切换后的笔记里。
  const targetId = currentId;
  const cd = e.clipboardData;
  const items = cd && cd.items;
  if (items) {
    for (const it of items) {
      if (it.type.indexOf('image') === 0) {
        const file = it.getAsFile();
        if (!file) break;
        // 行内只放缩略图；原图存独立键 img:<id>，点击时懒加载
        const thumb = await downscaleImage(file, PASTE_THUMB_EDGE);
        const orig = thumb ? await downscaleImage(file, PASTE_MAX_EDGE) : null;
        if (!thumb || !orig) { showMsgTip('图片解码失败，未插入', true, 2500); return; }
        // 目的笔记已切换/已删除：放弃插入，也不写 img: 原图键（避免孤儿数据）
        if (!targetId || currentId !== targetId || !currentNote || currentNote.deleted) {
          showMsgTip('已切换笔记，粘贴的图片未插入', true, 2500);
          return;
        }
        const imgId = 'img_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        editor.el.focus();
        try {
          await chrome.storage.local.set({ ['img:' + imgId]: orig });
          const img = document.createElement('img');
          img.src = thumb;                          // 行内：缩略图
          img.setAttribute('data-orig-id', imgId);  // 指向原图存储键
          img.setAttribute('style', NOTE_IMG_STYLE);
          img.alt = '';
          document.execCommand('insertHTML', false, img.outerHTML);
        } catch (_) {
          // 配额超限：回退为行内原图（牺牲体积换可用，绝不丢数据）
          const img = document.createElement('img');
          img.src = orig;
          img.setAttribute('data-orig-id', imgId);
          img.setAttribute('style', NOTE_IMG_STYLE);
          img.alt = '';
          document.execCommand('insertHTML', false, img.outerHTML);
        }
        persistSafe();
        return;
      }
    }
  }
  // 非图片内容：优先级链 —— 代码块原样文本 > HTML 保留字体样式 > JSON 美化 > 纯文本
  const text = (cd && cd.getData('text/plain')) || '';
  if (text && isInCodeBlock()) {
    // 光标已在代码块内 → 原样插入（保留换行/缩进），按代码处理；HTML 样式路径不适用
    insertTextIntoCodeBlock(text);
  } else if (!isInCodeBlock() && insertPastedHtml(cd)) {
    // HTML 路径：保留字体样式，已在 insertPastedHtml 内完成插入
  } else if (text) {
    // JSON → 自动美化 + 语法高亮，插为代码块；纯文本含 URL → 链接化后插入（粘贴的链接立即可点击）；
    // 其余按纯文本插入。注意：链接化走 sanitizeContent（先转义再白名单清洗 + linkify），
    // 与笔记存储/启动清洗同款逻辑，保证"粘贴即链接、重载后一致"。
    const jb = jsonBlockHtml(text);
    if (jb) {
      editor.el.focus();
      document.execCommand('insertHTML', false, jb);
    } else if (/https?:\/\//i.test(text)) {
      editor.el.focus();
      document.execCommand('insertHTML', false, sanitizeContent(escapeText(text), { thumbImg: true }));
    } else {
      document.execCommand('insertText', false, text);
    }
  }
  persistSafe();
});

// 粘贴 HTML 路径：sanitizeContent 清洗后保留字体样式插入。
// 返回 true 表示已插入；false 表示无 HTML 或清洗后无可用内容，调用方回落纯文本路径。
// 历史事故：旧版一律 insertText 纯文本，从别处复制的加粗/颜色等字体样式全部丢失，
// 用户感知"粘过来样式没了"；但也不能因此放行未清洗的 HTML（浮层/脚本风险）
function insertPastedHtml(cd) {
  const html = (cd && cd.getData('text/html')) || '';
  if (!html) return false;
  const clean = sanitizeContent(html, { thumbImg: true });
  // 清洗结果含非空白文本才插入：整页全是脚本/广告/外链卡片时结果为空，
  // 回落纯文本路径——避免插入一个空 shell 把用户实际复制的内容吞掉
  const probe = document.createElement('div');
  probe.innerHTML = clean;
  if (!probe.textContent.trim()) return false;
  editor.el.focus();
  document.execCommand('insertHTML', false, clean);
  return true;
}

function downscaleImage(file, maxEdge) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    // 解码/读取失败必须 resolve(null)：否则 await 永不返回，粘贴静默卡死
    reader.onerror = () => resolve(null);
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => resolve(null);
      img.onload = () => {
        // 按最长边约束（截图常是细高图，旧版只限宽会漏掉高边导致体积爆炸）
        const longest = Math.max(img.width, img.height) || 1;
        const scale = Math.min(1, maxEdge / longest);
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.8));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

// ===== 代码 / JSON 块 =====
// 光标是否落在代码块（<pre>）内
function isInCodeBlock() {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return false;
  let node = sel.anchorNode;
  if (node && node.nodeType === 3) node = node.parentNode;
  return !!(node && node.closest && node.closest('pre'));
}
// 在代码块内插入原始文本（保留换行/缩进）；空占位 <br> 先清掉
function insertTextIntoCodeBlock(text) {
  const sel = window.getSelection();
  let codeEl = null;
  if (sel && sel.rangeCount) {
    let node = sel.anchorNode;
    if (node && node.nodeType === 3) node = node.parentNode;
    codeEl = node && node.closest ? node.closest('code') : null;
  }
  if (!codeEl) { document.execCommand('insertText', false, text); return; }
  const tn = document.createTextNode(text);
  if (codeEl.innerHTML === '<br>' || codeEl.textContent === '') {
    codeEl.innerHTML = '';
    codeEl.appendChild(tn);
    placeCaretAtEnd(codeEl);
  } else {
    const range = sel.getRangeAt(0);
    range.deleteContents();
    range.insertNode(tn);
    range.setStartAfter(tn);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  }
}
function placeCaretAtEnd(el) {
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}
// 工具栏「代码」按钮：选中文字 → 包成代码块；无选中 → 插空代码块并把光标放进去（可直接粘贴代码）
onClick('codeBtn', () => {
  if (!currentId || !currentNote) { showMsgTip('暂无笔记，点左上角 + 新建', true); return; }
  const sel = window.getSelection();
  let selected = '';
  if (sel && sel.rangeCount && !sel.isCollapsed && editor.el.contains(sel.anchorNode)) {
    selected = sel.toString();
  }
  editor.el.focus();
  const beforePres = new Set(editor.el.querySelectorAll('pre'));
  document.execCommand('insertHTML', false, codeBlockHtml(selected));
  // 定位刚插入的 pre（不在插入前集合里），不是文档最后一个
  const last = [...editor.el.querySelectorAll('pre')].find((el) => !beforePres.has(el))
    || editor.el.querySelectorAll('pre')[editor.el.querySelectorAll('pre').length - 1];
  if (last) {
    const codeEl = last.querySelector('code') || last;
    if (!codeEl.textContent) codeEl.innerHTML = '<br>';
    placeCaretAtEnd(codeEl);
  }
  persistSafe();
});

onClick('newBtn', () => { if (!deletingNoteId) return newNote(); });
$('search').addEventListener('input', (e) => {
  endNotePress();
  clearNoteDeleteConfirm();
  renderList(e.target.value);
});

// 紧急恢复快捷键：界面被异常内容（如外来浮层）卡住点不动时，
// Ctrl+Shift+Backspace 直接清空当前笔记内容，让窗口立刻恢复可操作
window.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.shiftKey && e.key === 'Backspace') {
    e.preventDefault();
    // 消息折叠视图下 #editor 不是权威内容，禁用紧急清空以免误伤消息箱笔记
    if (inboxOpen || !currentId || !currentNote) return;
    // 不先改 currentNote.content（会让脏检查判定无改动不落盘、刷新复活），
    // 清空编辑区后 force 落盘
    editor.load('');
    persistSafe(true);
    setStatus('local');
  }
});

// 窗口标题带版本号（独立大窗的标题栏可直接看到，用于确认是否重新加载）
document.title = '浏览器笔记 v0.7.10';

// ===== 图片查看器：点击图片 → 放大查看（Esc / 点击关闭）=====
// 注意：用 style.display 控制显隐，不可用 hidden 属性——行内 display:flex 会压过 hidden
const lightbox = document.createElement('div');
lightbox.id = 'lightbox';
lightbox.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.88);z-index:2147483647;'
  + 'display:none;align-items:center;justify-content:center;cursor:zoom-out';
document.body.appendChild(lightbox);

// 把图片缩放到"接近铺满窗口"：小图（如按窗口 20% 存入的截图）自动放大，
// 大图自动缩小适应。CSS 的 width:auto + max-* 只会缩小不会放大，必须用 JS 算显式尺寸。
// 放大上限 4 倍——存入的图已被压缩，超倍放大只会更模糊，不会带来细节
function fitIntoView(el) {
  const availW = Math.max(60, (window.innerWidth || 600) - 28);
  const availH = Math.max(60, (window.innerHeight || 400) - 28);
  const natW = el.naturalWidth || 0;
  const natH = el.naturalHeight || 0;
  if (!natW || !natH) return;
  const scale = Math.min(availW / natW, availH / natH, 4);
  el.style.width = Math.max(1, Math.round(natW * scale)) + 'px';
  el.style.height = Math.max(1, Math.round(natH * scale)) + 'px';
}
function openLightbox(el) {
  lightbox.innerHTML = '';
  lightbox.appendChild(el);
  lightbox.style.display = 'flex';
  if (el.tagName === 'IMG') {
    if (el.complete && el.naturalWidth) fitIntoView(el);
    el.onload = () => fitIntoView(el);
  }
}
function closeLightbox() {
  lightbox.style.display = 'none';
  lightbox.innerHTML = '';
}
lightbox.addEventListener('click', closeLightbox);
// 窗口可拖拽缩放：缩放时重算大图尺寸，始终铺满当前窗口
window.addEventListener('resize', () => {
  if (lightbox.style.display !== 'flex') return;
  const img = lightbox.querySelector('img');
  if (img) fitIntoView(img);
});
// Esc 返回链：关闭注册记录面板 → 关灯箱
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (notePress || noteDeleteConfirmId) { cancelNoteGesture(); return; }
  if (recordsOpen) { closeRecords(); return; }
  closeLightbox();
});

// 图片查看 + 破图友好占位：笔记编辑区共用（事件委托，innerHTML 替换不影响）
function bindImageLightbox(container, onFallbackRemove) {
  if (!container) { console.warn('[browser-note] 图片灯箱绑定失败：容器不存在'); return; }
  container.addEventListener('click', (e) => {
    const img = e.target;
    if (!img || img.tagName !== 'IMG' || !img.getAttribute('src')) return;
    e.preventDefault();
    const origId = img.getAttribute('data-orig-id');
    const big = document.createElement('img');
    big.alt = '';
    big.style.cssText = 'max-width:calc(100vw - 28px);max-height:calc(100vh - 28px);width:auto;height:auto;'
      + 'background:#fff;border-radius:4px;box-shadow:0 8px 40px rgba(0,0,0,.45)';
    // 先看缩略图（即时），若指向独立存储的原图则异步替换为原图
    big.src = img.src;
    big.onerror = () => {
      lightbox.innerHTML = '';
      const tip = document.createElement('div');
      tip.textContent = origId ? '原图加载失败：可能已被清理或不可访问' : '图片加载失败：请检查图片链接是否可访问';
      tip.style.cssText = 'color:#fff;font-size:14px;padding:20px 28px;background:#3A3A38;border-radius:8px';
      lightbox.appendChild(tip);
    };
    if (origId) {
      chrome.storage.local.get('img:' + origId, (res) => {
        const orig = res && res['img:' + origId];
        if (orig) { big.onload = () => fitIntoView(big); big.src = orig; }
      });
    }
    openLightbox(big);
  });
  // 图片加载失败 → 替换为友好占位（替代浏览器默认的破图图标）
  container.addEventListener('error', (e) => {
    const img = e.target;
    if (!img || img.tagName !== 'IMG') return;
    if (img.dataset.fallbackShown) return;
    // 不替换原图节点：隐藏保留，persist 时剥占位恢复原图引用，避免占位文字污染正文、
    // 原图引用丢失；用户点占位才真正连图一起删除
    img.dataset.fallbackShown = '1';
    img.dataset.prevDisplay = img.style.display || '';
    img.style.display = 'none';
    const ph = document.createElement('div');
    ph.className = 'img-fallback';
    ph.textContent = '⚠ 图片加载失败 — 点此删除';
    ph.onclick = () => { ph.remove(); img.remove(); if (onFallbackRemove) onFallbackRemove(); };
    img.after(ph);
  }, true);
}
bindImageLightbox($('editor'), persistSafe);

// 链接点击 → 在浏览器新标签页打开（扩展弹窗/独立窗自身不会导航，必须显式走 chrome.tabs.create）
// 与图片灯箱共用事件委托：图片由灯箱接管（本分支对 IMG target 直接跳过），链接由本分支打开。
// 仅放行 http(s)（javascript: 等危险协议已在 sanitizeContent 上游被剥，这里双保险再校验一次）。
// 编辑态下点击链接直接打开——链接主要用于跳转；要编辑链接文字可用方向键移入或点链接外侧落光标
function bindLinkOpen(container) {
  if (!container) { console.warn('[browser-note] 链接点击绑定失败：容器不存在'); return; }
  container.addEventListener('click', (e) => {
    if (e.target && e.target.tagName === 'IMG') return; // 让图片灯箱处理
    const a = e.target.closest && e.target.closest('a');
    if (!a) return;
    const href = a.getAttribute('href') || '';
    if (!/^https?:\/\//i.test(href)) return;
    e.preventDefault();
    try {
      if (chrome && chrome.tabs && chrome.tabs.create) {
        chrome.tabs.create({ url: href, active: true });
      } else {
        window.open(href, '_blank', 'noopener,noreferrer');
      }
    } catch (_) { /* 上下文已失效等异常：静默忽略，不抛未处理 rejection */ }
  });
}
bindLinkOpen($('editor'));
bindLinkOpen($('inboxList'));
bindLinkOpen($('recordList'));

// 实时守护：每 1s 清掉任何混进文档的危险元素（外来 style/script/fixed 浮层）。
// 即使异常内容绕过清洗，也能在 1 秒内自愈，保证窗口始终可操作
setInterval(() => {
  document.querySelectorAll('.editor style, .editor script, .editor link, .editor iframe').forEach((el) => el.remove());
  document.querySelectorAll('.editor *').forEach((el) => {
    const s = el.getAttribute('style') || '';
    if (/position\s*:\s*(fixed|absolute|sticky)/i.test(s)) el.remove();
  });
}, 1000);

onClick('saveBtn', async () => {
  if (saveBtnBusy) return;
  saveBtnBusy = true;
  $('saveBtn').disabled = true;
  try {
  if (!currentId || !currentNote) { showMsgTip('暂无笔记，点左上角 + 新建', true); return; }
  if (inboxOpen) { showMsgTip('消息视图下无需保存', false, 1800); return; }
  const changed = await persist();
  if (!changed) { showMsgTip('无改动，未保存', false, 1800); return; }
  if (settings && settings.ak) {
    try {
      await recordChange(settings, {
        t: Date.now(),
        id: currentId,
        title: $('title').value || '(无标题)',
        action: '编辑',
      });
      await pushAll(settings, setStatus);
    } catch (e) {
      setStatus('error', e.message);
    }
  }
  } catch (e) {
    setStatus('error', '保存失败：' + (e.message || e));
  } finally {
    saveBtnBusy = false;
    $('saveBtn').disabled = false;
  }
});

onClick('menuBtn', async () => {
  const m = $('menu');
  m.hidden = !m.hidden;
  if (!m.hidden && currentNote) {
    $('menuInfo').textContent = '最近更新时间：' + fmtTime(currentNote.updatedAt);
  }
});
// 点菜单/变更记录面板外任意处收回（标准下拉行为）：
//   - #menu：点击落在 #menu 或 #menuBtn 内则不收
//   - #menuLogPanel：点击落在面板内部（含回退按钮）或 #menu 内（含「变更记录」按钮，用于 toggle）则不收；
//     点击编辑器/搜索框/笔记列表等外部区域 → 关闭面板（此前只关菜单、不关变更记录面板，
//     导致点编辑器时面板仍挂在页面上）
// 事件顺序：menuBtn/menuLog 的 onclick 先切换 hidden，再冒泡到此处——用 target 归属判断，
// 开/关两种点击都正确，且互不误伤（点「变更记录」不会触发此处把它秒关）
document.addEventListener('click', (e) => {
  const m = $('menu');
  if (m && !m.hidden) {
    const btn = $('menuBtn');
    if (!(m.contains(e.target) || (btn && btn.contains(e.target)))) m.hidden = true;
  }
  const panel = $('menuLogPanel');
  if (panel && !panel.hidden) {
    if (!panel.contains(e.target) && !m.contains(e.target)) panel.hidden = true;
  }
});
onClick('menuReset', async () => {
  try {
    await chrome.storage.local.remove('windowBounds');
    // 非独立窗口（普通标签页打开）绝不能缩放整个浏览器窗口，只清记忆尺寸
    if (isStandalone) {
      const w = await chrome.windows.getCurrent();
      if (w && w.type === 'popup') {
        await chrome.windows.update(w.id, { width: 600, height: 400 });
        // update 会触发 background 的 onBoundsChanged（400ms 防抖）把新 bounds
        // 写回，重置就白做了：等防抖落盘后再删一次
        setTimeout(() => { chrome.storage.local.remove('windowBounds').catch(() => {}); }, 700);
      }
    }
  } catch (e) {
    setStatus('error', '重置窗口失败：' + (e.message || e));
  }
  $('menu').hidden = true;
});
onClick('menuRefresh', async () => {
  if (menuRefreshBusy || autoPullBusy) { $('menu').hidden = true; return; }
  menuRefreshBusy = true;
  autoPullBusy = true; // 与切回窗口自动拉取互斥，防两路 pullSync 并发
  try {
    await persist();
    if (settings && settings.ak) {
      try {
        const beforeAt = currentId && notesCache[currentId] ? notesCache[currentId].updatedAt : 0;
        const st = await pullSync(settings, () => renderList($('search').value));
        // 拉取后重载当前笔记（与自动拉取共用），防旧正文反盖刚拉下的新版
        if (st !== 'error') await reloadAfterPull(beforeAt);
      } catch (e) {
        setStatus('error', e.message);
      }
    }
  } catch (e) {
    setStatus('error', '保存失败：' + (e.message || e));
  } finally {
    menuRefreshBusy = false;
    autoPullBusy = false;
    $('menu').hidden = true;
  }
});

// ===== 注册记录（原「文章」面板位置）=====
function escapeText(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

onClick('regBtn', () => openRecords());
onClick('recordsBack', () => closeRecords());

function openRecords() {
  if (inboxOpen) return; // 消息视图工具栏隐藏；记录从普通笔记工具栏进入
  recordsOpen = true;
  $('menu').hidden = true;
  $('menuLogPanel').hidden = true;
  recordEditingId = '';
  recordEditDraft = null;
  recordEditError = '';
  clearRecordDeleteConfirm(false);
  const pane = $('recordsPane');
  if (pane) pane.hidden = false;
  renderRecords();
}

function closeRecords() {
  recordsOpen = false;
  const pane = $('recordsPane');
  if (pane) pane.hidden = true;
  recordEditingId = '';
  recordEditDraft = null;
  recordEditError = '';
  clearRecordDeleteConfirm(false);
}

function clearRecordDeleteConfirm(withRender) {
  clearTimeout(recordDeleteTimer);
  recordDeleteTimer = 0;
  recordDeleteConfirmId = '';
  if (withRender) renderRecords();
}

function renderRecords() {
  if (!recordsOpen) return;
  const listEl = $('recordList');
  const chipsEl = $('recordChips');
  const countEl = $('recordsCount');
  if (!listEl || !chipsEl || !countEl) return;
  const records = currentRegisterRecords();
  // 筛选/编辑/确认态失效兜底，避免删完最后一条后卡在空列表或残留编辑行
  if (recordFilter !== '全部' && !records.some((r) => r.method === recordFilter)) recordFilter = '全部';
  if (recordEditingId && !records.some((r) => r.id === recordEditingId)) {
    recordEditingId = '';
    recordEditDraft = null;
    recordEditError = '';
  }
  if (recordDeleteConfirmId && !records.some((r) => r.id === recordDeleteConfirmId)) {
    clearTimeout(recordDeleteTimer);
    recordDeleteTimer = 0;
    recordDeleteConfirmId = '';
  }
  const msgTitles = new Map();
  const inboxNote = findInboxNote();
  if (inboxNote) {
    for (const e of parseInboxEntries(inboxNote.content || '')) {
      if (e.kind === 'message' && !msgTitles.has(e.id)) msgTitles.set(e.id, e.title);
    }
  }
  renderRecordsView({ countEl, chipsEl, listEl }, records, {
    filter: recordFilter,
    editingId: recordEditingId,
    editDraft: recordEditDraft || { address: '', method: '' },
    error: recordEditError,
    confirmId: recordDeleteConfirmId,
    msgTitles,
  }, {
    onFilter: (m) => {
      recordFilter = m;
      recordEditingId = '';
      recordEditDraft = null;
      recordEditError = '';
      clearRecordDeleteConfirm(false);
      renderRecords();
    },
    onEdit: (id) => {
      const rec = records.find((r) => r.id === id);
      if (!rec) return;
      clearRecordDeleteConfirm(false);
      recordEditingId = id;
      recordEditDraft = { address: rec.address, method: rec.method };
      recordEditError = '';
      renderRecords();
    },
    onEditAddress: (value) => {
      if (recordEditingId && recordEditDraft) recordEditDraft.address = value;
    },
    onEditPickMethod: (m) => {
      if (recordEditingId && recordEditDraft) {
        recordEditDraft.method = m;
        recordEditError = '';
        renderRecords();
      }
    },
    onCancelEdit: () => {
      recordEditingId = '';
      recordEditDraft = null;
      recordEditError = '';
      renderRecords();
    },
    onSaveEdit: (id) => void saveRecordEdit(id),
    onDeleteStart: (id) => {
      recordEditingId = '';
      recordEditDraft = null;
      recordEditError = '';
      recordDeleteConfirmId = id;
      clearTimeout(recordDeleteTimer);
      recordDeleteTimer = setTimeout(() => {
        recordDeleteTimer = 0;
        recordDeleteConfirmId = '';
        renderRecords();
      }, 4000);
      renderRecords();
    },
    onCancelDelete: () => clearRecordDeleteConfirm(true),
    onDeleteConfirm: (id) => {
      clearRecordDeleteConfirm(false);
      void deleteRecord(id);
    },
    onCopy: (rec) => copyRegisterAddress(rec.address),
    onJump: (msgId) => void jumpToInboxMessage(msgId),
  });
}

// 注册记录写入隐藏笔记「📝 注册记录」：首次自动建笔记并落状态，失败整表回滚。
async function persistRegNoteNext(buildNext) {
  let note = findRegNote();
  if (!note) {
    const next = buildNext('');
    if (!next) return { ok: true, changed: false };
    const now = Date.now();
    note = { id: uid(), title: REG_NOTE_TITLE, content: next, createdAt: now, updatedAt: now, deleted: false };
    notesCache[note.id] = note;
    try {
      // 合并写入（v0.7.5，走查第 2 条）：保留其他窗口新建/更新的条目
      notesCache = await writeNotesMerged(notesCache);
    } catch (e) {
      delete notesCache[note.id];
      return { ok: false, error: (e && e.message) || String(e) };
    }
    regNoteId = note.id;
    try { await writeRegState({ noteId: note.id }); } catch (_) { /* 状态写失败可用标题+标记兜底找回 */ }
    if (settings && settings.ak) scheduleSync(note.id, settings, setStatus);
    updateRegBadge();
    return { ok: true, changed: true, note };
  }
  const prevContent = note.content || '';
  const prevUpdatedAt = note.updatedAt;
  const next = buildNext(prevContent);
  if (next === prevContent) return { ok: true, changed: false, note };
  note.content = next;
  note.updatedAt = Date.now();
  notesCache[note.id] = note;
  try {
    // 合并写入（v0.7.5，走查第 2 条）
    notesCache = await writeNotesMerged(notesCache);
  } catch (e) {
    note.content = prevContent;
    note.updatedAt = prevUpdatedAt;
    notesCache[note.id] = note;
    return { ok: false, error: (e && e.message) || String(e) };
  }
  if (regNoteId !== note.id) {
    regNoteId = note.id;
    try { await writeRegState({ noteId: note.id }); } catch (_) { /* 同上 */ }
  }
  if (settings && settings.ak) scheduleSync(note.id, settings, setStatus);
  updateRegBadge();
  return { ok: true, changed: true, note };
}

// ===== 消息详情里的登记表单 =====
function resetInboxRegForm() {
  inboxRegFormId = '';
  inboxRegDraft = { address: '', method: '' };
  inboxRegError = '';
}

function openInboxRegForm(msgId) {
  const note = currentId && notesCache[currentId];
  const html = (note && note.content) || '';
  const entry = parseInboxEntries(html).find((e) => e.kind === 'message' && e.id === msgId);
  if (!entry) return;
  const record = currentRegisterRecords().find((r) => r.msgId === msgId);
  inboxRegFormId = msgId;
  inboxRegDraft = record
    ? { address: record.address, method: record.method }
    : { address: defaultRegisterAddress(entry), method: '' };
  inboxRegError = '';
  renderInboxView();
  try {
    const input = $('inboxList')
      && $('inboxList').querySelector('.inbox-item[data-msg-id="' + msgId + '"] .reg-input');
    if (input) {
      input.focus();
      if (typeof input.select === 'function') input.select();
    }
  } catch (_) { /* 聚焦失败不影响登记 */ }
}

const regSaveBusy = new Set(); // 登记/记录保存防连点：双击会按新建生成两条重复记录
async function saveInboxReg(msgId) {
  if (regSaveBusy.has('reg:' + msgId)) return;
  regSaveBusy.add('reg:' + msgId);
  try { await saveInboxRegInner(msgId); } finally { regSaveBusy.delete('reg:' + msgId); }
}
async function saveInboxRegInner(msgId) {
  const err = validateRegDraft(inboxRegDraft);
  if (err) {
    inboxRegError = err;
    renderInboxView();
    return;
  }
  const existing = currentRegisterRecords().find((r) => r.msgId === msgId) || null;
  const rec = existing
    ? { ...existing, address: inboxRegDraft.address.trim(), method: inboxRegDraft.method }
    : {
      id: newRegisterRecordId(),
      msgId,
      address: inboxRegDraft.address.trim(),
      method: inboxRegDraft.method,
      at: formatRegisterTime(),
    };
  const r = await persistRegNoteNext((prev) => upsertRegisterRecordBlock(prev, rec));
  if (!r.ok) {
    if (inboxRegFormId === msgId) inboxRegError = '保存失败：' + r.error;
    renderInboxView();
    showMsgTip('保存失败：' + r.error, true);
    return;
  }
  // 保存期间用户已打开另一条的登记表单时，不清掉新表单草稿
  if (inboxRegFormId === msgId) resetInboxRegForm();
  renderInboxView();
  showMsgTip(existing ? '已保存修改' : '已记录到「注册记录」', false, 1800);
}

async function unregisterByMsgId(msgId) {
  const rec = currentRegisterRecords().find((r) => r.msgId === msgId);
  if (!rec) return;
  const r = await persistRegNoteNext((prev) => removeRegisterRecordBlock(prev, rec.id));
  if (!r.ok) {
    showMsgTip('取消登记失败：' + r.error, true);
    return;
  }
  // 墓碑：并发合并时防止另一台未同步到删除的设备把这条记录带回来
  try { await addRegTombstone(rec.id); } catch (_) { /* 墓碑写失败不阻断取消登记 */ }
  renderInboxView();
  showMsgTip('已取消登记', false, 1800);
}

async function saveRecordEdit(id) {
  if (regSaveBusy.has('edit:' + id)) return;
  regSaveBusy.add('edit:' + id);
  try { await saveRecordEditInner(id); } finally { regSaveBusy.delete('edit:' + id); }
}
async function saveRecordEditInner(id) {
  const draft = recordEditDraft || { address: '', method: '' };
  const err = validateRegDraft(draft);
  if (err) {
    recordEditError = err;
    renderRecords();
    return;
  }
  const rec = currentRegisterRecords().find((r) => r.id === id);
  if (!rec) {
    recordEditingId = '';
    recordEditDraft = null;
    recordEditError = '';
    renderRecords();
    return;
  }
  const next = { ...rec, address: draft.address.trim(), method: draft.method };
  const r = await persistRegNoteNext((prev) => upsertRegisterRecordBlock(prev, next));
  if (!r.ok) {
    if (recordEditingId === id) recordEditError = '保存失败：' + r.error;
    renderRecords();
    showMsgTip('保存失败：' + r.error, true);
    return;
  }
  // 筛选中改了方式：改完的记录不再命中当前筛选时回到「全部」，避免看起来像被删了
  if (recordFilter !== '全部' && next.method !== recordFilter) recordFilter = '全部';
  // 保存期间用户已打开另一条的编辑行时，不清掉新草稿
  if (recordEditingId === id) {
    recordEditingId = '';
    recordEditDraft = null;
    recordEditError = '';
  }
  renderRecords();
  showMsgTip('已保存修改', false, 1800);
}

async function deleteRecord(id) {
  const rec = currentRegisterRecords().find((r) => r.id === id);
  if (!rec) {
    renderRecords();
    return;
  }
  const r = await persistRegNoteNext((prev) => removeRegisterRecordBlock(prev, rec.id));
  if (!r.ok) {
    showMsgTip('删除失败：' + r.error, true);
    renderRecords();
    return;
  }
  // 墓碑：并发合并时防止另一台未同步到删除的设备把这条记录带回来
  try { await addRegTombstone(rec.id); } catch (_) { /* 墓碑写失败不阻断删除 */ }
  if (recordFilter !== '全部' && !currentRegisterRecords().some((x) => x.method === recordFilter)) {
    recordFilter = '全部';
  }
  renderRecords();
  showMsgTip('已删除登记记录', false, 1800);
}

function copyRegisterAddress(text) {
  const done = (ok) => showMsgTip(ok ? '已复制注册地址' : '复制失败，请手动复制', !ok, 1800);
  const fallback = () => {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
      document.body.removeChild(ta);
      done(!!ok);
    } catch (_) {
      done(false);
    }
  };
  if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => done(true), fallback);
  } else {
    fallback();
  }
}

// 从注册记录点来源标题：切回消息箱视图、清掉筛选、展开并定位该条消息
async function jumpToInboxMessage(msgId) {
  const inboxNote = findInboxNote();
  if (!inboxNote) {
    showMsgTip('消息箱笔记已不存在，无法跳回来源消息', true);
    return;
  }
  // 来源消息已被删除：明确提示，不切进消息箱让用户对着列表猜
  const exists = parseInboxEntries(inboxNote.content || '')
    .some((e) => e.kind === 'message' && e.id === msgId);
  if (!exists) {
    showMsgTip('来源消息已不在消息箱中（可能已被删除）', true);
    return;
  }
  closeRecords();
  inboxGroupFilter = '全部';
  inboxSubFilter = '全部';
  inboxExpanded.add(msgId);
  await selectNote(inboxNote.id);
  try {
    const el = $('inboxList')
      && $('inboxList').querySelector('.inbox-item[data-msg-id="' + msgId + '"]');
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
    else showMsgTip('来源消息未能定位（可能已被删除）', true);
  } catch (_) { /* 定位失败不影响展开 */ }
}

// ===== 消息箱（核心闭环）=====
// 只读拉取私有仓库 → 累加进「📥 消息箱」笔记。追加在页面侧串行执行：
// persist() 是整表写、notesCache 是权威副本，固定顺序
//   persist() → 拉取 → persist() → 追加 → editor.load() + 恢复光标 → 写 storage → 写状态。
// 源头仓库只读：本模块只发 GET，扩展永不写 muse-messages。

function showMsgTip(text, isFail, ms) {
  const tip = $('msgTip');
  if (!tip) return;
  if (!text) { tip.hidden = true; return; }
  tip.textContent = text;
  tip.className = 'msg-tip' + (isFail ? ' fail' : '');
  tip.hidden = false;
  clearTimeout(showMsgTip._t);
  const ttl = Number.isFinite(ms) && ms > 0 ? ms : (isFail ? 9000 : 6000);
  showMsgTip._t = setTimeout(() => { tip.hidden = true; }, ttl);
}

// ===== 消息折叠列表独立展示层（v0.6.9）=====
// 折叠态/分组态只存内存 Set，笔记 HTML 仅保留 <!-- msg:id --> + 时间行 + 正文，
// 因此既能经 sanitizeContent / 七牛同步 / GitHub 备份，又不会保存一次就散架。
function renderInboxView() {
  const list = $('inboxList');
  if (!list) return;
  const note = currentId && notesCache[currentId];
  if (note) currentNote = note;
  const html = (note && note.content) || (currentNote && currentNote.content) || '';
  const entries = parseInboxEntries(html);
  const sum = summarizeInbox(entries);
  // 筛选失效兜底：删除/编辑后对应类型已无条目，自动回到「全部」
  if (inboxGroupFilter !== '全部' && !sum.groups.some((g) => g.key === inboxGroupFilter)) inboxGroupFilter = '全部';
  if (inboxSubFilter !== '全部' && !sum.woolSubs.some((s) => s.key === inboxSubFilter)) inboxSubFilter = '全部';
  if (inboxGroupFilter !== '羊毛') inboxSubFilter = '全部';
  const countEl = $('inboxCount');
  if (countEl) {
    let text = '共 ' + sum.total + ' 条';
    if (sum.groups.length > 1) text += ' · ' + sum.groups.length + ' 组';
    if (sum.woolSubs.length > 1) text += ' · 羊毛 ' + sum.woolSubs.length + ' 类';
    countEl.textContent = text;
  }
  // 清理已不存在的展开态/编辑态/确认态，避免拉取/删除后内存残留
  const liveIds = new Set(entries.filter((e) => e.kind === 'message').map((e) => e.id));
  for (const id of Array.from(inboxExpanded)) if (!liveIds.has(id)) inboxExpanded.delete(id);
  if (inboxEditingId && !liveIds.has(inboxEditingId)) { inboxEditingId = ''; inboxDraft = null; }
  if (inboxDeleteConfirmId && !liveIds.has(inboxDeleteConfirmId)) {
    clearTimeout(inboxDeleteTimer); inboxDeleteTimer = 0; inboxDeleteConfirmId = '';
  }
  if (inboxRegFormId && !liveIds.has(inboxRegFormId)) resetInboxRegForm();
  renderInboxChips($('inboxChips'), $('inboxSubChips'), entries, {
    groupFilter: inboxGroupFilter,
    subFilter: inboxSubFilter,
    onFilterGroup: (key) => {
      inboxGroupFilter = key;
      inboxSubFilter = '全部';
      renderInboxView();
    },
    onFilterSub: (key) => {
      inboxSubFilter = key;
      renderInboxView();
    },
  });
  // 全量重建前暂存未保存草稿（仅内存，不写盘）：拉取刷新/筛选/写盘失败回滚都不得吞掉用户输入
  const oldEdit = inboxEditingId ? list.querySelector('.inbox-edit-area') : null;
  if (oldEdit) inboxDraft = oldEdit.innerHTML;
  renderInboxEntries(list, entries, {
    expandedIds: inboxExpanded,
    editingId: inboxEditingId,
    groupFilter: inboxGroupFilter,
    subFilter: inboxSubFilter,
    regRecords: currentRegisterRecords(),
    regFormId: inboxRegFormId,
    regDraft: inboxRegDraft,
    regError: inboxRegError,
    onToggle: toggleInboxEntry,
    onEdit: (id) => { inboxEditingId = id; inboxDraft = null; renderInboxView(); },
    onCancelEdit: () => { inboxEditingId = ''; inboxDraft = null; renderInboxView(); },
    onSaveEdit: (id, editEl) => void saveInboxEdit(id, editEl),
    onDelete: (id) => void handleInboxDeleteClick(id),
    onCancelDelete: () => { clearTimeout(inboxDeleteTimer); inboxDeleteTimer = 0; inboxDeleteConfirmId = ''; renderInboxView(); },
    confirmDeleteId: inboxDeleteConfirmId,
    onOpenReg: (id) => openInboxRegForm(id),
    onEditReg: (id) => openInboxRegForm(id),
    onUnreg: (id) => void unregisterByMsgId(id),
    onSaveReg: (id) => void saveInboxReg(id),
    onCancelReg: () => { resetInboxRegForm(); renderInboxView(); },
    onPickRegMethod: (m) => { inboxRegDraft.method = m; inboxRegError = ''; renderInboxView(); },
    onRegAddressInput: (v) => { inboxRegDraft.address = v; },
  });
  // 编辑行被筛选/折叠暂时隐藏时保留草稿，重新可见后回填
  if (inboxEditingId && inboxDraft !== null) {
    const newEdit = list.querySelector('.inbox-edit-area');
    if (newEdit) newEdit.innerHTML = inboxDraft;
  }
}

function toggleInboxEntry(id) {
  if (inboxExpanded.has(id)) {
    inboxExpanded.delete(id);
    if (inboxEditingId === id) { inboxEditingId = ''; inboxDraft = null; }
  } else {
    inboxExpanded.add(id);
  }
  // 登记表单同时只允许开在一条消息上：收起该条或展开/收起别的消息都关闭表单
  if (inboxRegFormId && (inboxRegFormId !== id || !inboxExpanded.has(id))) resetInboxRegForm();
  renderInboxView();
}

async function saveInboxEdit(id, editEl) {
  const note = currentId && notesCache[currentId];
  if (!note || !isInboxNote(note)) return;
  const lines = htmlToLines(editEl.innerHTML).map((s) => s.trim()).filter(Boolean);
  if (!lines.length) { showMsgTip('内容不能为空，已取消保存', true); return; }
  const prev = note.content || '';
  const next = replaceMessageBlockContent(prev, id, lines);
  if (next === prev) { inboxEditingId = ''; inboxDraft = null; renderInboxView(); return; }
  note.content = next;
  note.updatedAt = Date.now();
  notesCache[note.id] = note;
  currentNote = note;
  inboxEditingId = '';
  inboxDraft = null;
  try {
    // 合并写入（v0.7.5，走查第 2 条）：保留其他窗口新增/更新的笔记
    notesCache = await writeNotesMerged(notesCache);
  } catch (e) {
    note.content = prev;
    notesCache[note.id] = note;
    showMsgTip('保存失败：' + ((e && e.message) || e), true);
    renderInboxView();
    return;
  }
  if (settings && settings.ak) scheduleSync(note.id, settings, setStatus);
  renderInboxView();
  showMsgTip('已保存编辑');
}

// 行内二次确认（v0.6.9）：第一次点「删除」只把该条按钮换成「取消 / 确认删除」，
// 4 秒无操作自动还原；不再弹原生 confirm 大框。再点「确认删除」才执行真正删除。
function handleInboxDeleteClick(id) {
  if (inboxDeleteConfirmId !== id) {
    inboxDeleteConfirmId = id;
    clearTimeout(inboxDeleteTimer);
    inboxDeleteTimer = setTimeout(() => {
      inboxDeleteTimer = 0;
      inboxDeleteConfirmId = '';
      renderInboxView();
    }, 4000);
    renderInboxView();
    return;
  }
  clearTimeout(inboxDeleteTimer);
  inboxDeleteTimer = 0;
  inboxDeleteConfirmId = '';
  void deleteInboxEntry(id);
}

async function deleteInboxEntry(id) {
  const note = currentId && notesCache[currentId];
  if (!note || !isInboxNote(note)) return;
  const prev = note.content || '';
  const next = removeMessageBlock(prev, id);
  if (next === prev) { showMsgTip('未找到该消息块，未删除', true); return; }
  note.content = next;
  note.updatedAt = Date.now();
  notesCache[note.id] = note;
  currentNote = note;
  inboxExpanded.delete(id);
  // 只清被删条目自己的编辑态，另一条的未保存草稿不能被连带清掉
  if (inboxEditingId === id) { inboxEditingId = ''; inboxDraft = null; }
  if (inboxRegFormId === id) resetInboxRegForm();
  try {
    // 合并写入（v0.7.5，走查第 2 条）：保留其他窗口新增/更新的笔记
    notesCache = await writeNotesMerged(notesCache);
  } catch (e) {
    note.content = prev;
    notesCache[note.id] = note;
    showMsgTip('删除保存失败：' + ((e && e.message) || e), true);
    renderInboxView();
    return;
  }
  // 墓碑防复活：scanTombstones 对零标记行遵守 gate='no-markers' 不批量误判；
  // 此处是用户明确删除单个 id：无论快照是否记录过它（含 no-markers / 旧版状态），
  // 都必须精确把该 id 移入 deletedIds，避免被当成幽灵 id 下次重拉复活。
  try {
    const st = await readInboxState();
    const nextState = scanTombstones(next, st).state;
    nextState.pulledIds = nextState.pulledIds.filter((x) => x !== id);
    if (!nextState.deletedIds.includes(id)) nextState.deletedIds.push(id);
    if (Array.isArray(nextState.inNoteIds)) nextState.inNoteIds = nextState.inNoteIds.filter((x) => x !== id);
    await writeInboxState(nextState);
  } catch (_) { /* 状态写失败不阻断删除，下次拉取墓碑扫描兜底 */ }
  if (settings && settings.ak) scheduleSync(note.id, settings, setStatus);
  renderInboxView();
  // 删除提示只短暂展示 1.8 秒，不长时间挡住列表
  showMsgTip('已删除，下次拉取不会复活', false, 1800);
}

async function refreshInboxButton(extra) {
  const btn = $('msgBtn');
  if (!btn) return;
  let st;
  try { st = await readInboxState(); } catch (_) { return; }
  syncInboxNoteId(st);
  const parts = ['拉取消息：只读拉取 GitHub 私有仓库，累加进「' + INBOX_NOTE_TITLE + '」笔记'];
  parts.push(st.lastPullAt ? '上次拉取：' + fmtTime(st.lastPullAt) : '尚未拉取过');
  if (extra && typeof extra.added === 'number') parts.push('本次新增 ' + extra.added + ' 条');
  if (st.lastPullError) parts.push('上次失败：' + st.lastPullError);
  btn.title = parts.join('\n');
}

function createInboxNote() {
  const now = Date.now();
  const note = { id: uid(), title: INBOX_NOTE_TITLE, content: '', createdAt: now, updatedAt: now, deleted: false };
  notesCache[note.id] = note;
  return note;
}

let inboxPullInFlight = null;
function pullInbox() {
  if (inboxPullInFlight) return inboxPullInFlight;
  inboxPullInFlight = doPullInbox().finally(() => { inboxPullInFlight = null; });
  return inboxPullInFlight;
}

async function doPullInbox() {
  const btn = $('msgBtn');
  if (btn) btn.disabled = true;
  try {
    await persist(); // 先把用户未保存输入落盘
    const r = await pullInboxMessages();
    if (!r.ok) {
      const reason = r.reason || '拉取失败';
      // 失败只允许改 lastPullError：返回没带 state（如配置/状态读取失败）时回退读当前状态，
      // 两者都拿不到就什么都不写——绝不能用空对象覆盖 noteId/pulledIds/deletedIds
      let base = r.state || null;
      if (!base) { try { base = await readInboxState(); } catch (_) { /* 读不到状态就不写 */ } }
      if (base) {
        try { await writeInboxState({ ...base, lastPullError: reason }); } catch (_) { /* 忽略 */ }
        syncInboxNoteId(base);
      }
      showMsgTip(reason, true);
      await refreshInboxButton();
      return { ...r, reason };
    }
    await persist(); // 网络往返期间的输入再落一次盘，之后同步计算直到 editor.load()
    const state = r.state;
    // v0.7.5（走查第 8 条）：state.noteId 指向的笔记必须真的像消息箱（专用标题或含消息
    // 标记）；状态损坏/笔记被改作他用时不能把消息灌进一篇普通笔记。
    let note = state.noteId ? notesCache[state.noteId] : null;
    if (note && !looksLikeInboxNote(note)) note = null;
    // 状态丢失/被清空（noteId 为空或指向已删笔记）时，先接管按「专用标题 + 消息标记」
    // 兜底识别的旧消息箱笔记，而不是新建第二篇——旧版会新建，新笔记接管 noteId 后
    // 旧篇（仍带全部历史消息）按「有 noteId 只认 noteId」的判定变成普通笔记暴露在列表里。
    if (!note || note.deleted) {
      const legacy = findInboxNote();
      if (legacy && legacy.id !== state.noteId) note = legacy;
    }
    const rebuilt = !note || note.deleted;
    if (rebuilt) note = createInboxNote();

    const prevContent = note.content || '';
    let html = prevContent;
    let nextState = {
      ...state,
      pulledIds: [...state.pulledIds],
      deletedIds: [...state.deletedIds],
      inNoteIds: Array.isArray(state.inNoteIds) ? [...state.inNoteIds] : null,
    };
    if (!rebuilt) nextState = scanTombstones(html, nextState).state;
    // 去重第二道：HTML 里已有同一 <!-- msg:id --> 标记的条目不再追加（状态表过期也不重复落块）
    const freshItems = filterNewItems(r.items, html);
    if (freshItems.length) html += freshItems.map(buildMessageBlockHtml).join('');
    // v0.7.5（走查第 14 条）：更正条目 supersedes 的旧消息已在笔记里的，给旧块打
    // 「⚠️已被更正」标记（不删改用户内容），新块自身带「⚠️ 更正旧消息：…」行
    if (Array.isArray(r.supersededIds) && r.supersededIds.length) {
      const mk = markSupersededInHtml(html, r.supersededIds);
      if (mk.marked.length) html = mk.html;
      // v0.7.6：被更正的旧 id 入墓碑。只靠本次窗口内的 superseded 集合过滤时，
      // 之后某次补拉若只含旧条目、不含更正条目（窗口错开），旧消息会作为
      // 新消息复活；入 deletedIds 后 known 集合恒过滤。旧块保留在笔记里
      // （已打标记），只是不再被当作新消息追加。
      const sup = new Set(r.supersededIds);
      nextState.pulledIds = nextState.pulledIds.filter((x) => !sup.has(x));
      if (Array.isArray(nextState.inNoteIds)) {
        nextState.inNoteIds = nextState.inNoteIds.filter((x) => !sup.has(x));
      }
      for (const sid of sup) {
        if (!nextState.deletedIds.includes(sid)) nextState.deletedIds.push(sid);
      }
    }
    const contentChanged = rebuilt || html !== prevContent;

    const isCurrent = currentId === note.id;
    // 消息折叠视图下只重渲染 #inboxList（保留展开态），绝不把整篇笔记灌进 #editor；
    // 普通笔记视图仍走原 editor.load() + 光标恢复路径。
    const inboxDisplay = inboxOpen && isCurrent && isInboxNote(note);
    if (contentChanged) {
      const sel = isCurrent && !inboxDisplay ? captureSelectionOffsets(editor.el) : null;
      note.content = html;
      note.updatedAt = Date.now();
      if (isCurrent) {
        currentNote = note;
        if (inboxDisplay) renderInboxView();
        else {
          editor.load(html);
          if (sel) restoreSelectionOffsets(editor.el, sel);
        }
      }
      const snapshot = { ...notesCache, [note.id]: note };
      try {
        // 合并写入（v0.7.5，走查第 2 条）：保留其他窗口新增/更新的笔记，不用旧快照整表覆盖
        notesCache = await writeNotesMerged(snapshot);
      } catch (e) {
        note.content = prevContent;
        // 新建的消息箱笔记从未落盘：必须从内存缓存移除，否则后续 selectNote()/persist()
        // 会把这篇空笔记写出去，状态也不得指向它
        if (rebuilt) delete notesCache[note.id];
        if (isCurrent) {
          if (inboxDisplay) renderInboxView();
          else editor.load(prevContent);
        }
        const reason = '写入本地存储失败（可能是 10MB 配额已满）：' + ((e && e.message) || e)
          + '；本次消息未写入笔记';
        showMsgTip(reason, true);
        const persistedNoteId = rebuilt ? '' : note.id;
        try { await writeInboxState({ ...nextState, noteId: persistedNoteId, lastPullError: reason }); } catch (_) { /* 忽略 */ }
        syncInboxNoteId({ noteId: persistedNoteId });
        return { ok: false, reason };
      }
    }

    nextState.noteId = note.id;
    syncInboxNoteId(nextState); // 与状态写入同步更新内存标识，renderList 立即隐藏消息箱条目
    for (const it of r.items) if (!nextState.pulledIds.includes(it.id)) nextState.pulledIds.push(it.id);
    // 记录已确认出现在笔记 HTML 里的 id 快照（含去重命中的旧标记），供下次墓碑扫描区分删块与幽灵 id
    nextState.inNoteIds = mergeInNoteIds(nextState, html);
    nextState.lastPullAt = Date.now();
    nextState.lastPullError = '';
    try { await writeInboxState(nextState); }
    catch (e) { showMsgTip('消息已写入笔记，但去重状态保存失败：' + ((e && e.message) || e), true); }

    renderList($('search').value);
    // 无新内容（也没有重建笔记）时不刷新 updatedAt、不整表写：否则每次空拉取都会把
    // 本机时间顶新，影响切回窗口时的 LWW 拉取与无谓的云端同步
    if (contentChanged && settings && settings.ak) scheduleSync(note.id, settings, setStatus);
    const parts = [freshItems.length ? '新增 ' + freshItems.length + ' 条消息' : '没有新消息'];
    if (rebuilt) parts.push('已重建「' + INBOX_NOTE_TITLE + '」笔记');
    for (const w of r.warnings || []) parts.push(w);
    showMsgTip(parts.join('；'));
    await refreshInboxButton({ added: freshItems.length });
    return { ok: true, added: freshItems.length, noteId: note.id };
  } catch (e) {
    const reason = '拉取消息异常：' + ((e && e.message) || e);
    showMsgTip(reason, true);
    return { ok: false, reason };
  } finally {
    if (btn) btn.disabled = false;
  }
}

// 消息视图隔离：左侧页签列表永远不含消息箱，唯一入口是 #msgBtn。
// 不在消息视图 → 拉取最新消息并 selectNote 切到消息箱笔记；
// 已在消息视图 → 只拉取刷新（doPullInbox 已在当前编辑区追加并恢复光标，不重复切换、不丢未保存编辑）。
let msgBtnBusy = false;
onClick('msgBtn', async () => {
  if (msgBtnBusy) return;
  msgBtnBusy = true;
  const btn = $('msgBtn');
  if (btn) btn.disabled = true;
  const wasInboxView = !!(inboxNoteId && currentId === inboxNoteId);
  const startId = currentId;
  try {
    const r = await pullInbox();
    let st = null;
    try { st = await readInboxState(); } catch (_) { /* 状态不可读则不切换视图 */ }
    if (st) syncInboxNoteId(st);
    // 以已落盘状态为准：绝不切到仅在内存态新建、未成功落盘的消息箱笔记
    const targetId = (st && st.noteId) || '';
    const target = targetId ? notesCache[targetId] : null;
    if (wasInboxView) return; // 已在消息视图：仅刷新内容，不重复切换
    // 拉取是网络长耗时：期间用户已切到其他笔记则不强制拽回消息箱
    if (currentId !== startId && currentId !== targetId) {
      if (r && r.ok) showMsgTip('消息已拉取，点「消息」按钮查看', false, 2500);
      return;
    }
    if (target && !target.deleted) {
      await selectNote(target.id);
    } else if (!r || !r.ok) {
      showMsgTip('暂无消息箱内容，且拉取失败：' + ((r && r.reason) || '未知错误'), true);
    }
  } catch (e) {
    showMsgTip('打开消息箱失败：' + ((e && e.message) || e), true);
  } finally {
    msgBtnBusy = false;
    if (btn) btn.disabled = false;
  }
});

let menuLogSeq = 0; // 变更记录面板加载序号：慢的旧加载不许盖新打开的面板
onClick('menuLog', async () => {
  const seq = ++menuLogSeq;
  $('menu').hidden = true;
  const panel = $('menuLogPanel');
  panel.hidden = !panel.hidden;
  if (panel.hidden) return;
  panel.innerHTML = '<div class="log-loading">加载中…</div>';
  // 未配置密钥：变更记录与数据回退都依赖七牛，统一给出明确空态（此前的
  // "未配置七牛同步" 只覆盖变更记录，现在回退区也一并不可用）
  if (!settings || !settings.ak) {
    panel.innerHTML = '<div class="log-empty">未配置七牛同步：变更记录与数据回退均不可用</div>';
    return;
  }
  // 两路并行：拉变更记录 + 拉可回退快照列表（含本地 pending 顶上的 CDN 延迟期条目）
  const [log, snapList] = await Promise.all([
    fetchChangelog(settings),
    (async () => { try { return await listSnapshots(settings); } catch (_) { return []; } })(),
  ]);
  if (seq !== menuLogSeq || panel.hidden) return; // 加载期间已关/重开，旧结果丢弃
  // —— 变更记录区（结构映射，文本走 textContent 防 XSS）——
  let html = '';
  if (log === null) html += '<div class="log-empty">变更记录加载失败</div>';
  else if (!log.length) html += '<div class="log-empty">暂无变更记录</div>';
  else html += log
    .map(() => '<div class="log-item"><span class="log-action"></span><span class="log-title"></span><div class="log-time"></div></div>')
    .join('');
  // —— 回退区标题 + 结果提示 + 快照列表容器 ——
  html += '<div class="log-sep">近期可回退快照</div>';
  html += '<div class="log-tip" id="menuLogTip" hidden></div>';
  html += '<div id="menuSnapList"></div>';
  panel.innerHTML = html;
  const acts = panel.querySelectorAll('.log-action');
  const titles = panel.querySelectorAll('.log-title');
  const times = panel.querySelectorAll('.log-time');
  if (Array.isArray(log)) {
    log.forEach((e, i) => {
      acts[i].textContent = e.action;
      titles[i].textContent = e.title || '(无标题)';
      times[i].textContent = fmtTime(e.t);
    });
  }
  if (seq !== menuLogSeq || panel.hidden) return;
  // —— 回退快照列表（含「回退」按钮，与设置页「数据回退」卡片同套逻辑）——
  await renderSnapList(settings, snapList);
});

// 在「变更记录」面板内渲染近期可回退快照列表 + 回退按钮。
// 功能与设置页「数据回退」卡片一致（同一套 listSnapshots/rollbackTo），
// 让用户在弹窗里也能直接回退，不必再打开设置页。回退成功后会刷新本地
// 笔记视图（rollbackTo 已替换本地 notes 并推送），编辑区立即反映新状态。
async function renderSnapList(s, list) {
  const box = $('menuSnapList');
  if (!box) return;
  if (!list || !list.length) {
    box.innerHTML = '<div class="log-empty">暂无可回退快照（每小时自动创建一份）</div>';
    return;
  }
  // 标记「生效中」：刚从 CDN 延迟期顶上的本地 pending 条目（文件已进源站，
  // 但 CDN 边缘还没刷出，列表先由本地条目顶上）——告知用户不是坏了
  const pend = new Set((await chrome.storage.local.get('pendingSnapshots')).pendingSnapshots?.map((e) => e.at) || []);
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
    if (pend.has(e.at)) {
      meta.textContent += ' · 生效中';
      btn.title = '快照已存入云端，CDN 正在传播（通常几分钟）。若回退失败请稍后重试';
    }
    btn.onclick = async () => {
      // 回退是破坏性操作：confirm 讲清三条——安全网、传播范围、不可撤销性
      const ok = confirm(`确定把笔记回退到 ${absTime(e.at)} 的状态吗？\n\n`
        + '· 当前数据会先自动存为一份快照，可随时再回退回来\n'
        + '· 其他浏览器下次同步时会采用这个状态\n'
        + '· 回退后新建的笔记会被删除（以墓碑形式同步）');
      if (!ok) return;
      if (rollbackBusy) return;
      rollbackBusy = true;
      // 禁用全部回退按钮，防两个回退并发交错执行
      box.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      try {
        // v0.7.5（走查第 10 条）：先把防抖中的未保存草稿落盘——否则安全网快照里没有它，
        // 回退替换本地 notes 时这段刚输入的内容会一起丢失
        // 草稿落盘失败必须中止回退：否则安全网快照里没有草稿，回退替换后永久丢失
        try { await persist(); } catch (e) { throw new Error('草稿保存失败，已中止回退：' + ((e && e.message) || e)); }
        const r = await rollbackTo(s, e.at);
        if (r.safety) await addPendingSnapshot(r.safety); // 安全网快照同样顶着延迟立即显示
        showLogTip(`已回退：恢复 ${r.restored} 条`
          + (r.tombstoned ? `，删除回退后新建的 ${r.tombstoned} 条` : ''));
        // 回退已替换本地 notes：刷新内存缓存与列表，让编辑区立即反映新状态
        notesCache = await getNotes();
        try { syncInboxNoteId(await readInboxState()); } catch (_) { /* 忽略 */ }
        try { syncRegNoteId(await readRegState()); } catch (_) { /* 忽略 */ }
        renderList($('search').value);
        // 回退后同样不得展示消息内容：当前停在消息箱/注册记录隐藏笔记时改选最近编辑的普通笔记，没有则新建空笔记
        const cur = currentId && notesCache[currentId];
        if (cur && !cur.deleted && !isInboxNote(cur) && !isRegNote(cur)) {
          await selectNote(cur.id);
        } else {
          const fallback = latestOrdinaryNote(notesCache);
          if (fallback) await selectNote(fallback.id);
          else await newNote();
        }
      } catch (err) {
        showLogTip('回退失败：' + (err && err.message ? err.message : err), true);
      }
      rollbackBusy = false;
      // 列表刷新失败时旧按钮也不能一直禁用
      box.querySelectorAll('button').forEach((b) => { b.disabled = false; });
      // 重新拉取快照列表，刷新面板（含刚建的安全网快照、pending 交棒）
      try {
        const newList = await listSnapshots(s);
        await renderSnapList(s, newList);
      } catch (_) { /* 拉取失败：保留现有列表 */ }
    };
    row.append(time, meta, btn);
    box.appendChild(row);
  }
}

// 面板内回退结果提示（复用 .log-tip，4s 后自动隐藏；err=true 切换红色错误样式）
function showLogTip(text, err) {
  const tip = $('menuLogTip');
  if (!tip) return;
  tip.textContent = text;
  tip.className = 'log-tip' + (err ? ' err' : '');
  tip.hidden = false;
  clearTimeout(showLogTip._t);
  showLogTip._t = setTimeout(() => { tip.hidden = true; }, 4000);
}

// 多窗口：本地 notes 变化则刷新列表（同步内存缓存，不重载荷当前正在编辑的内容）
onNotesChanged((newVal) => {
  notesCache = newVal || {};
  // 同步当前笔记引用：别的窗口/外部写入替换 notes 时，persist() 不能继续用旧对象
  // 把新内容覆写回去；编辑区与外来正文确有差异且无待保存输入时同步显示
  const cur = currentId && notesCache[currentId];
  // 本窗口提交的删除由 deleteNoteById 负责切换，避免先绘制一帧没有选中项的列表。
  if (cur?.deleted && deletingNoteId === currentId) return;
  if (cur?.deleted) {
    // 另一窗口删除当前笔记时，不能让旧编辑器继续向墓碑写入正文。
    const fallback = latestOrdinaryNote(notesCache);
    const draft = persistTimer && !inboxOpen ? { title: $('title').value, content: editorContentForSave() } : null;
    clearTimeout(persistTimer);
    persistTimer = null;
    currentId = currentNote = null;
    if (draft) {
      // 并发编辑：保留待保存的内容为新笔记，不复用被删 id。
      currentNote = { ...blankNote(Date.now()), ...draft };
      currentId = currentNote.id;
      notesCache[currentId] = currentNote;
      setEmptyState(false);
      // 草稿新笔记必须直接落盘：走 schedulePersist 会被 persist 脏检查判定
      // 「DOM 与新笔记内容相同=无改动」挡掉，关窗即丢
      const draftId = currentId;
      writeNotesMerged(notesCache)
        .then((merged) => {
          notesCache = merged;
          if (currentId === draftId && merged[draftId]) currentNote = merged[draftId];
          if (settings && settings.ak) scheduleSync(draftId, settings, setStatus);
          renderList($('search').value);
        })
        .catch((e) => setStatus('error', '草稿保存失败：' + (e.message || e)));
    } else if (fallback) {
      selectNote(fallback.id)
        .catch((e) => setStatus('error', '删除后切换失败：' + (e.message || e)));
    } else {
      // 普通笔记已被删光：进入空状态，不自动新建空白笔记反复累积
      setEmptyState(true);
    }
  } else if (cur && !cur.deleted) {
    currentNote = cur;
    if (inboxOpen && isInboxNote(cur)) {
      // 消息视图由独立展示层渲染；不触碰隐藏的 #editor，也不打乱展开态
      renderInboxView();
    } else {
      const rawCur = cur.content || '';
      const rawEditor = editor.getContent();
      if (rawCur !== rawEditor && !persistTimer) {
        const incoming = sanitizeContent(rawCur, { thumbImg: true });
        const shown = sanitizeContent(rawEditor, { thumbImg: true });
        if (incoming !== shown) editor.load(incoming);
      }
    }
  }
  if (recordsOpen) renderRecords();
  // 确认删除态指向的笔记被外部删掉/覆盖成墓碑时，及时撤掉红色确认态
  if (noteDeleteConfirmId && (!notesCache[noteDeleteConfirmId] || notesCache[noteDeleteConfirmId].deleted)) {
    clearNoteDeleteConfirm();
  }
  renderList($('search').value);
});

// 设置页换七牛空间/密钥后，已打开的主窗口必须立刻改用新配置：否则内存里仍是旧
// settings，之后每次自动保存都会按旧目标推送。目标变更时 saveSettings 已清掉
// lastPullAt，新配置的首次推送仍要先成功拉取新空间才会被 ensurePulled 放行。
if (chrome.storage && chrome.storage.onChanged) {
  // 防抖合并连续保存（设置页多字段/多区块先后落盘），只更新内存配置+状态提示，
  // 不自动拉取、不打断正在进行的编辑；下次同步/拉消息自然用新配置
  let settingsReloadTimer = null;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || (!changes.settings && !changes.githubMessages)) return;
    const msgChanged = !!changes.githubMessages;
    clearTimeout(settingsReloadTimer);
    settingsReloadTimer = setTimeout(() => {
      loadSettings()
        .then(async () => {
          if (msgChanged) {
            setStatus('消息仓库配置已更新，下次拉取消息时生效');
          } else if (currentId && currentNote) {
            setStatus(await readSyncStatus(settings, { syncing: syncInFlight }));
          }
        })
        .catch(() => { /* 设置重载失败不打断当前编辑 */ });
    }, 500);
  });
}

(async () => {
  // 自动快照定时器自愈（v0.5.22）：扩展更新/SW 冷启动偶发导致 alarm 丢失，
  // 页面启动是最可靠的"用户回来了"信号，请 SW 重建定时器并按需补跑快照。
  // 这里不发任何云端请求、不直接写云——闸门与留痕全在 SW（见 background.js）
  try {
    const p = chrome.runtime.sendMessage({ type: 'ensure-alarms' });
    if (p && typeof p.catch === 'function') p.catch(() => { /* SW 未就绪不影响本地 */ });
  } catch (_) { /* 同上 */ }
  await loadSettings();
  notesCache = await getNotes();
  // 尽早同步消息箱/注册记录标识：启动阶段 pullSync 的回调可能先触发 renderList
  try { syncInboxNoteId(await readInboxState()); } catch (_) { /* 忽略：按标题+标记兜底 */ }
  try { syncRegNoteId(await readRegState()); } catch (_) { /* 忽略：按标题+标记兜底 */ }
  // 启动时清洗全部笔记内容（历史脏内容/外来浮层自动修复），有改动则落盘
  let dirty = false;
  for (const n of Object.values(notesCache)) {
    if (n.deleted) {
      // 旧同步通道可能只标 deleted、保留原正文；清掉内容但不改变删除时序。
      if (n.title || n.content) { n.title = ''; n.content = ''; dirty = true; }
      continue;
    }
    const raw = n.content || '';
    const clean = sanitizeContent(raw, { thumbImg: true });
    if (clean !== raw) {
      n.content = clean; // 清洗不刷 updatedAt：否则 LWW 压过其他设备刚编辑的新版
      dirty = true;
    }
  }
  // 合并写入（v0.7.5，走查第 2 条）：启动清洗只应更新被清洗的条目，不能用启动时读到的
  // 旧快照把这段时间其他窗口刚写入的条目抹掉
  if (dirty) notesCache = await writeNotesMerged(notesCache);
  // 先尝试从七牛恢复（即使本地被清空也能拉回），再决定是否新建空白笔记。
  // 网络类操作全部容错：同步/备份失败绝不能阻断 UI 初始化（本地优先）
  if (settings && settings.ak) {
    // 拉取先行（跨浏览器数据安全）：「本地权威覆盖」语义下，没拉过就推会把云端
    // 索引覆写成本地子集。启动时先拉取并落 lastPullAt，后续推送才放行
    // （sync.js 的 ensurePulled 同款闸门把关 pushAll/scheduleSync）。
    // 拉取可达（含云端无索引的 404）才落戳；网络失败不落，下次启动重试
    let pulledOk = false; // 本浏览器是否已确认拉取过（决定能否写云端：备份等）
    try {
      const pulled = await chrome.storage.local.get('lastPullAt');
      pulledOk = !!pulled.lastPullAt;
      if (!pulled.lastPullAt) {
        const st = await pullSync(settings, () => renderList($('search').value));
        if (st !== 'error') { await markLastPull(settings); pulledOk = true; }
        notesCache = await getNotes();
      }
    } catch (_) { /* 忽略：拉取失败不阻塞启动 */ }
    // 备份放在拉取之后，且仅在本浏览器已成功拉取过（pulledOk）时进行——
    // 没拉取过的浏览器本地视图不完整，其备份会覆写云端更完整的当天备份。
    // backupRecent/recordChange 内部另有同款 ensurePulled 闸门兜底 SW 定时路径
    if (pulledOk) {
      // 拉取成功信号落持久化戳：原 pulledOk 只是本 IIFE 的局部变量，SW 完全看不到，
      // 后台路径可能在未拉取的浏览器上写云。github-backup.js 里还会用 resetStampAt
      // 让清空前的旧戳作废——清空后必须重新拉取再备份。
      try { await markGithubPullOk(); } catch (_) { /* 标记失败不阻塞启动 */ }
      try { await maybeBackup(settings); } catch (_) { /* 忽略：备份失败不阻塞启动 */ }
      // GitHub 每日全量兜底（v0.5.23）：① 只在 pulledOk 之后触发；② 内部按 UTC
      // 自然日键 githubBackupLastFullDate 去重，两台设备同日同内容靠 tree 比对
      // 零提交；③ 失败不标日期，下次打开自动重试。
      // 不 await：Git Data 流程交给 SW 执行，页面先完成 UI 初始化；发消息本身
      // 已整体兜底（扩展重载时 sendMessage 同步抛异常不会变成 Uncaught Error）。
      try { void requestFullBackup('daily'); } catch (_) { /* 同上：不阻塞启动 */ }
    }
  }
  // 图片原图 GC：回收已删除/已替换笔记中不再被引用的 img:<id> 存储键，避免无限膨胀
  // 图片原图 GC 移到拉取之后：拉取前本地可能为空/不全，会把云端笔记的原图当孤儿删掉；本地完全为空时跳过
  try {
    if (Object.keys(notesCache).length === 0) throw new Error('skip-gc-empty');
    const referenced = new Set();
    for (const n of Object.values(notesCache)) {
      const html = n.content || '';
      const re = /data-orig-id="([^"]+)"/g;
      let m;
      while ((m = re.exec(html)) !== null) referenced.add(m[1]);
    }
    const all = await chrome.storage.local.get(null);
    const stale = Object.keys(all).filter((k) => k.startsWith('img:') && !referenced.has(k.slice(4)));
    if (stale.length) await chrome.storage.local.remove(stale);
  } catch (_) { /* GC 失败不阻塞启动 */ }
  // 保留删除标记及时间戳。重启时直接剔除会让旧快照在下次拉取时恢复已删笔记。
  // 启动默认视图：消息箱是独立视图，只从 #msgBtn 进入；即使上次关闭时停在消息箱，
  // 打开扩展也不得直接显示消息内容。优先选最近编辑的普通笔记；没有则新建空笔记。
  // 这里不额外写盘/推送，沿用 selectNote 的既有语义。
  try { syncInboxNoteId(await readInboxState()); } catch (_) { /* 忽略 */ }
  try { syncRegNoteId(await readRegState()); } catch (_) { /* 忽略 */ }
  const notes = Object.values(notesCache)
    .filter((n) => n && !n.deleted && !isInboxNote(n) && !isRegNote(n))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if (notes.length === 0) {
    // 首次使用（本地完全无笔记）才自动建空白；已有墓碑/隐藏笔记说明用户删光了
    // 普通笔记，进入空状态，不再每次启动新建一篇空白并同步累积
    if (Object.keys(notesCache).length === 0) await newNote();
    else setEmptyState(true);
  } else await selectNote(notes[0].id);
  // 消息箱：清理旧消息面板遗留键并刷新按钮提示
  try {
    await refreshInboxButton();
  } catch (_) { /* 消息箱初始化失败不阻塞启动 */ }
})();
