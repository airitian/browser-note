import {
  listNotes, getNote, getNotes, upsertNote, getSettings, onNotesChanged,
} from '../lib/storage.js';
import { Editor, sanitizeContent, NOTE_IMG_STYLE } from '../lib/editor.js';
import { scheduleSync, pullSync, pushAll, readSyncStatus, recordChange, fetchChangelog, maybeBackup, listSnapshots, rollbackTo, addPendingSnapshot } from '../lib/sync.js';
import { markGithubPullOk, requestFullBackup } from '../lib/github-backup.js';
import {
  getMessagesConfig, readInboxState, writeInboxState, readInboxTitles, writeInboxTitles,
  pullInboxMessages, buildMessageBlockHtml, appendBlocksToHtml, scanTombstones,
  markSupersededInHtml, acquirePullLock, releasePullLock, cleanupLegacyKeys,
  restoreDeletedIds, resetInboxState, localDateKey, INBOX_NOTE_TITLE,
  captureSelectionOffsets, restoreSelectionOffsets, toggleKeepAtCursor, archiveInboxHtml,
} from '../lib/messages.js';
import { fetchVideoNoteList, loadVideoNoteTitles, fetchVideoNote, renderArticleContent } from '../lib/articles.js';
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
let articlesOpen = false;  // 文章面板是否打开（Esc 返回链用）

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
  const items = notes.filter((n) => !f || (n.title || '').toLowerCase().includes(f));
  const list = $('noteList');
  list.innerHTML = '';
  items.forEach((n, i) => {
    const div = document.createElement('div');
    div.className = 'note-item' + (n.id === currentId ? ' active' : '');
    // Array.from 取首个码点：emoji 等代理对字符不会被切成半个；纯空白标题按无标题处理
    const head = (n.title || '').trim();
    div.textContent = head ? Array.from(head)[0] : String(i + 1);
    div.title = (n.title || '(无标题)') + ' · ' + fmtTime(n.updatedAt);
    div.onclick = () => selectNote(n.id);
    list.appendChild(div);
  });
}

async function selectNote(id) {
  // 切换前先把旧笔记的未保存修改落盘（防抖定时器可能还没到时间），
  // 否则旧笔记的最近输入会丢——用户感知"刚输入的内容不见了"
  if (currentId && currentNote && currentId !== id) await persist();
  currentId = id;
  currentNote = notesCache[id] || (await getNote(id));
  if (currentNote) {
    $('title').value = currentNote.title || '';
    const raw = currentNote.content || '';
    const clean = sanitizeContent(raw, { thumbImg: true });
    editor.load(clean);
    // 内容被清洗过（含浮层/破图）→ 立刻把干净版本写回本地+云端
    if (clean !== raw) {
      currentNote.content = clean;
      currentNote.updatedAt = Date.now();
      notesCache[currentId] = currentNote;
      await chrome.storage.local.set({ notes: { ...notesCache } });
      if (settings && settings.ak) scheduleSync(currentId, settings, setStatus);
    }
    // 历史假阳性：此处曾无条件 setStatus(settings && settings.ak ? 'synced' : 'local')，
    // 只要配了 AK 就绿灯，哪怕从未推送 / 推送失败 / 本地有新改动。
    // 改为只读判定持久化戳：七牛笔记 + 索引全链路成功后才可能显示"已同步"
    setStatus(await readSyncStatus(settings, { syncing: syncInFlight }));
  }
  renderList($('search').value);
}

async function newNote() {
  // 同上：新建前先保存旧笔记，防止防抖窗口内的输入丢失
  if (currentId && currentNote) await persist();
  const id = uid();
  const now = Date.now();
  const note = { id, title: '', content: '', createdAt: now, updatedAt: now, deleted: false };
  notesCache[id] = note;
  currentId = id;
  currentNote = note;
  $('title').value = '';
  editor.load('');
  renderList($('search').value);
  $('title').focus();
  // 立即落盘（不再先 get 再 set）
  await chrome.storage.local.set({ notes: { ...notesCache } });
  if (settings && settings.ak) {
    try {
      await recordChange(settings, { t: now, id, title: '(新建)', action: '创建' });
    } catch (_) { /* 变更记录失败不影响新建 */ }
  }
}

// 防抖保存：停输 500ms 才落盘（此前每次按键都整表写存储 + 重排列表，既卡又乱）
let persistTimer = null;
function schedulePersist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => { persistTimer = null; void persist(); }, 500);
}

async function persist() {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  if (!currentId || !currentNote) return;
  currentNote.title = $('title').value;
  currentNote.content = editor.getContent();
  currentNote.updatedAt = Date.now();
  notesCache[currentId] = currentNote;
  // 直接整表写入，去掉"先 get 后 set"的竞态窗口；弹窗关闭前也能尽快落盘
  await chrome.storage.local.set({ notes: { ...notesCache } });
  if (settings && settings.ak) scheduleSync(currentId, settings, setStatus);
  // 不在这里重排列表：编号按创建时间固定，输入过程中重渲染只会让编号无谓跳动
}

// 自动保存：停输 500ms 落本地 + 触发异步同步（最终态）
editor.onChange(schedulePersist);
$('title').addEventListener('input', schedulePersist);
$('editor').addEventListener('blur', () => persist());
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
    notesCache = await getNotes();
    renderList($('search').value);
    const cur = currentId && notesCache[currentId];
    if (cur && !cur.deleted && cur.updatedAt !== beforeAt) {
      // 当前笔记有更新：重载编辑区让用户立刻看到另一浏览器改的内容。
      // selectNote 对同一 id 不会再次 persist，安全。
      await selectNote(currentId);
    }
  } catch (_) { /* 拉取异常不影响本地使用 */ }
  finally { autoPullBusy = false; }
}

// 弹窗关闭/隐藏时补一次保存，并通知后台 SW 立即补推（防抖定时器随弹窗关闭会死掉）。
// persist 的存储写入同样可能因上下文失效被拒，卸载路径上静默吞掉，不产生未处理 rejection
window.addEventListener('pagehide', () => { persist().catch(() => {}); flushSyncSafe(); });
window.addEventListener('blur', () => { windowWasAway = true; });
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
  const cd = e.clipboardData;
  const items = cd && cd.items;
  if (items) {
    for (const it of items) {
      if (it.type.indexOf('image') === 0) {
        const file = it.getAsFile();
        if (!file) break;
        // 行内只放缩略图；原图存独立键 img:<id>，点击时懒加载
        const thumb = await downscaleImage(file, PASTE_THUMB_EDGE);
        const orig = await downscaleImage(file, PASTE_MAX_EDGE);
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
        persist();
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
  persist();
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
    reader.onload = () => {
      const img = new Image();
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
  const sel = window.getSelection();
  let selected = '';
  if (sel && sel.rangeCount && !sel.isCollapsed && editor.el.contains(sel.anchorNode)) {
    selected = sel.toString();
  }
  editor.el.focus();
  document.execCommand('insertHTML', false, codeBlockHtml(selected));
  const pres = editor.el.querySelectorAll('pre');
  const last = pres[pres.length - 1];
  if (last) {
    const codeEl = last.querySelector('code') || last;
    if (!codeEl.textContent) codeEl.innerHTML = '<br>';
    placeCaretAtEnd(codeEl);
  }
  persist();
});

onClick('newBtn', newNote);
$('search').addEventListener('input', (e) => renderList(e.target.value));

// 紧急恢复快捷键：界面被异常内容（如外来浮层）卡住点不动时，
// Ctrl+Shift+Backspace 直接清空当前笔记内容，让窗口立刻恢复可操作
window.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.shiftKey && e.key === 'Backspace') {
    e.preventDefault();
    if (!currentId || !currentNote) return;
    currentNote.content = '';
    notesCache[currentId] = currentNote;
    editor.load('');
    persist();
    setStatus('local');
  }
});

// 窗口标题带版本号（独立大窗的标题栏可直接看到，用于确认是否重新加载）
document.title = '浏览器笔记 v0.6.0';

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
// Esc 返回链：阅读中 → 文章列表 → 关闭文章面板 → 关灯箱
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const reader = $('articleReader');
  if (reader && !reader.hidden) { reader.hidden = true; return; }
  if (articlesOpen) { closeArticles(); return; }
  closeLightbox();
});

// 图片查看 + 破图友好占位：笔记编辑区与文章阅读区共用（事件委托，innerHTML 替换不影响）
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
    const ph = document.createElement('div');
    ph.className = 'img-fallback';
    ph.textContent = '⚠ 图片加载失败 — 点此删除';
    ph.onclick = () => { ph.remove(); if (onFallbackRemove) onFallbackRemove(); };
    img.replaceWith(ph);
  }, true);
}
bindImageLightbox($('editor'), () => persist());
bindImageLightbox($('articleContent'));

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
bindLinkOpen($('articleContent'));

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
  await persist();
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
  // 默认入口即独立窗口：清掉记忆的尺寸/位置，当前窗口重置为默认 600×400
  await chrome.storage.local.remove('windowBounds');
  const w = await chrome.windows.getCurrent();
  await chrome.windows.update(w.id, { width: 600, height: 400 });
  $('menu').hidden = true;
});
onClick('menuRefresh', async () => {
  await persist();
  if (settings && settings.ak) {
    try {
      await pullSync(settings, () => renderList($('search').value));
    } catch (e) {
      setStatus('error', e.message);
    }
  }
  $('menu').hidden = true;
});

// ===== 文章阅读（文章来源：七牛 video2note 空间的视频笔记 Markdown）=====
function escapeText(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

onClick('articleBtn', () => openArticles());
onClick('articlesBack', () => closeArticles());
onClick('articlesRefresh', () => loadArticleList());
onClick('readerBack', () => { $('articleReader').hidden = true; });

async function openArticles() {
  articlesOpen = true;
  $('menu').hidden = true;
  $('articlesPane').hidden = false;
  await loadArticleList();
}

function closeArticles() {
  articlesOpen = false;
  $('articlesPane').hidden = true;
  $('articleReader').hidden = true;
}

async function loadArticleList() {
  $('articleReader').hidden = true;
  const list = $('articleList');
  list.innerHTML = '<div class="article-empty">加载中…</div>';
  const r = await fetchVideoNoteList(settings);
  if (!articlesOpen) return; // 加载期间已返回笔记
  if (!r.ok) {
    list.innerHTML = '<div class="article-empty">加载失败：' + escapeText(r.error)
      + '<br><span class="article-tip">检查网络后点右上角「⟳ 刷新」重试</span></div>';
    return;
  }
  if (!r.items.length) {
    list.innerHTML = '<div class="article-empty">暂无文章<br><span class="article-tip">'
      + '文章来源为七牛 video2note 空间的视频笔记，生成后即可在这里阅读</span></div>';
    return;
  }
  const titles = await loadVideoNoteTitles(settings, r.items);
  if (!articlesOpen) return; // 标题加载期间已返回笔记
  list.innerHTML = '';
  r.items.forEach((a) => {
    const title = titles.get(a.key) || a.filename;
    const item = document.createElement('div');
    item.className = 'article-item';
    const t = document.createElement('div');
    t.className = 'article-item-title';
    t.textContent = title;
    const d = document.createElement('div');
    d.className = 'article-item-time';
    d.textContent = a.updatedAt ? fmtTime(a.updatedAt) : '';
    item.appendChild(t);
    item.appendChild(d);
    item.onclick = () => openArticle(a.key, title);
    list.appendChild(item);
  });
}

async function openArticle(key, fallbackTitle) {
  const content = $('articleContent');
  $('articleTitle').textContent = fallbackTitle || '加载中…';
  $('articleMeta').textContent = '';
  content.innerHTML = '<div class="article-empty">加载中…</div>';
  $('articleReader').hidden = false;
  try {
    const text = await fetchVideoNote(settings, key);
    if (!articlesOpen) return; // 加载期间已返回笔记
    $('articleTitle').textContent = fallbackTitle || '(无标题)';
    content.innerHTML = renderArticleContent(text || '');
  } catch (e) {
    if (!articlesOpen) return;
    $('articleTitle').textContent = fallbackTitle || '文章';
    content.innerHTML = '<div class="article-empty">打开失败：' + escapeText(e.message || '未知错误') + '</div>';
  }
}

// ===== 消息箱（v0.6.0）=====
// 只读拉取 GitHub 私有仓库（默认 airitian/muse-messages）→ 累加进专用笔记「📥 消息箱」。
// 追加**必须**在页面侧串行执行：persist() 是整表写、notesCache 是权威副本，service worker
// 追加会被用户停输后的整表写覆盖抹掉（且 id 已记录 → 永久丢失）。固定顺序：
//   await persist() → 追加新块 → 写 storage → editor.load() + 恢复光标/选区。
// 源头仓库只读：本模块只发 GET，扩展永不写 muse-messages。

function showMsgTip(text, isFail) {
  const tip = $('msgTip');
  if (!tip) return;
  if (!text) { tip.hidden = true; return; }
  tip.textContent = text;
  tip.className = 'msg-tip' + (isFail ? ' fail' : '');
  tip.hidden = false;
  clearTimeout(showMsgTip._t);
  showMsgTip._t = setTimeout(() => { tip.hidden = true; }, isFail ? 9000 : 6000);
}

// 按钮 title 承载「上次拉取时间 / 本次新增 N 条 / 上次失败原因」（工具栏无余量放文字）
async function refreshInboxButton(extra) {
  const btn = $('msgBtn');
  if (!btn) return;
  let st;
  try { st = await readInboxState(); } catch (_) { return; }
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

// 单飞：重复点击共享同一次执行，绝不重复累加；跨窗口另有 storage 锁兜底
let inboxPullInFlight = null;
function pullInbox(opts = {}) {
  if (inboxPullInFlight) return inboxPullInFlight;
  inboxPullInFlight = doPullInbox(opts).finally(() => { inboxPullInFlight = null; });
  return inboxPullInFlight;
}

async function doPullInbox({ extraDates = [] } = {}) {
  const btn = $('msgBtn');
  if (btn) btn.disabled = true;
  let lockId = null;
  try {
    lockId = await acquirePullLock();
    if (!lockId) {
      showMsgTip('另一个窗口正在拉取消息，本次已跳过');
      return { ok: false, skipped: true, reason: '另一个窗口正在拉取' };
    }
    // ① 先把用户未保存输入落盘（禁止静默吞输入）
    await persist();
    const r = await pullInboxMessages({ extraDates });
    if (!r.ok) {
      // 失败：笔记保持原样，只记录错误原因
      try {
        const st = r.state || await readInboxState();
        await writeInboxState({ ...st, lastPullError: r.reason || '拉取失败' });
      } catch (_) { /* 状态写失败不影响笔记内容 */ }
      showMsgTip(r.reason || '拉取失败', true);
      await refreshInboxButton();
      return r;
    }
    // ①b 网络往返期间用户可能又输入了：追加前再落一次盘，之后全程同步计算，
    //     直到 editor.load() 之前没有任何 await —— 用户输入不可能被吞。
    await persist();

    const state = r.state;
    const titles = r.titles || {};
    const warnings = [...(r.warnings || [])];

    // ② 专用笔记：noteId 失效（笔记被整篇删除）→ 重建，pulledIds 保留（旧消息不重复灌入）
    let note = state.noteId ? notesCache[state.noteId] : null;
    let rebuilt = false;
    if (!note || note.deleted) { note = createInboxNote(); rebuilt = true; }

    const prevContent = note.content || '';
    let html = prevContent;
    let nextState = { ...state, pulledIds: [...state.pulledIds], deletedIds: [...state.deletedIds] };

    // ③ 墓碑扫描（两道闸在 scanTombstones 内：标记行全无 / 内容仍在 → 不入墓碑）
    if (!rebuilt) {
      const tomb = scanTombstones(html, nextState, titles);
      nextState = tomb.state;
      if (tomb.gate === 'no-markers') warnings.push(tomb.warning);
      else if (tomb.moved.length) {
        warnings.push('检测到 ' + tomb.moved.length + ' 条消息已被整块删除，已记为「已删」（不会复活）');
      }
    }

    // ④ 追加：一次批量拼好，不逐条触发同步
    if (r.items.length) html = appendBlocksToHtml(html, r.items.map((it) => buildMessageBlockHtml(it)));

    // ⑤ 更正标记：**必须在追加之后**，且用**全部已知关系**（本批 + 历史持久化的
    //    supersededMap），否则同批到达的旧块还不在 html 里、new→old 顺序下 old 后到
    //    时该批又已不在 fresh 里，两种顺序都会永久漏标。
    //    - 只在标记行后插入「⚠️已被更正」行，绝不删除或改写用户编辑过的内容；
    //    - 旧块已被用户删除（id 在 deletedIds）→ 跳过；
    //    - markSupersededInHtml 幂等：已标记过的不重复插入。
    const relationMap = r.supersededMap || {};
    const deletedSet = new Set(nextState.deletedIds);
    const idsToMark = Object.keys(relationMap).filter((id) => !deletedSet.has(id));
    if (idsToMark.length) {
      const marked = markSupersededInHtml(html, idsToMark);
      html = marked.html;
      if (marked.marked.length) warnings.push('已为 ' + marked.marked.length + ' 条旧消息加上「已被更正」标记');
    }
    nextState.supersededMap = relationMap;

    // ⑥ 先让编辑区与新内容对齐（此后用户继续输入只会叠加在新内容之上，不会被整表写抹掉）
    const isCurrent = currentId === note.id;
    const sel = isCurrent ? captureSelectionOffsets(editor.el) : null;
    note.content = html;
    note.updatedAt = Date.now();
    if (isCurrent) {
      currentNote = note;
      editor.load(html);
      if (sel) restoreSelectionOffsets(editor.el, sel);
    }

    // ⑦ 写 notes（失败 → 回滚且绝不记 pulledIds，避免消息永久丢失 / 半追加）
    const snapshot = { ...notesCache, [note.id]: note };
    try {
      await chrome.storage.local.set({ notes: snapshot });
    } catch (e) {
      note.content = prevContent;
      note.updatedAt = Date.now();
      if (isCurrent) editor.load(prevContent);
      const reason = '写入本地存储失败（可能是 10MB 配额已满）：' + ((e && e.message) || e)
        + '；本次消息未写入笔记';
      showMsgTip(reason, true);
      try { await writeInboxState({ ...nextState, noteId: note.id, lastPullError: reason }); } catch (_) { /* 忽略 */ }
      return { ok: false, reason };
    }
    notesCache = snapshot;

    // ⑧ 状态 + 块首文本指纹（供墓碑第二道闸使用）
    nextState.noteId = note.id;
    for (const it of r.items) {
      if (!nextState.pulledIds.includes(it.id)) nextState.pulledIds.push(it.id);
    }
    nextState.lastPullAt = Date.now();
    nextState.lastPullError = '';
    const nextTitles = { ...titles };
    for (const it of r.items) nextTitles[it.id] = it.headText;
    try {
      await writeInboxState(nextState);
      await writeInboxTitles(nextTitles);
    } catch (e) {
      warnings.push('消息已写入笔记，但去重状态保存失败：' + ((e && e.message) || e) + '（下次拉取可能重复累加）');
    }

    renderList($('search').value);
    if (settings && settings.ak) scheduleSync(note.id, settings, setStatus);

    // ⑨ 提示
    const parts = [r.items.length ? '新增 ' + r.items.length + ' 条消息' : '没有新消息'];
    if (rebuilt) parts.push('已重建「' + INBOX_NOTE_TITLE + '」笔记');
    if (r.sensitive && r.sensitive.length) {
      const sample = r.sensitive.slice(0, 3).map((s) => s.id + '（' + s.kinds.join('/') + '）').join('、');
      parts.push('⚠️ ' + r.sensitive.length + ' 条含敏感信息（手机号/密钥）：' + sample
        + (r.sensitive.length > 3 ? ' 等' : '') + '，请检查后再同步');
    }
    for (const w of warnings) parts.push(w);
    showMsgTip(parts.join('；'), !!(r.sensitive && r.sensitive.length));
    await refreshInboxButton({ added: r.items.length });
    return { ok: true, added: r.items.length, noteId: note.id, warnings };
  } catch (e) {
    const reason = '拉取消息异常：' + ((e && e.message) || e);
    showMsgTip(reason, true);
    return { ok: false, reason };
  } finally {
    if (lockId) { try { await releasePullLock(lockId); } catch (_) { /* 忽略 */ } }
    if (btn) btn.disabled = false;
  }
}

onClick('msgBtn', () => { void pullInbox(); });
onClick('menuPullMessages', () => {
  $('menu').hidden = true;
  void pullInbox();
});
onClick('menuPullByDate', async () => {
  $('menu').hidden = true;
  const raw = prompt('按日期补拉（格式 YYYY-MM-DD，多个日期用逗号或空格分隔，最多 31 天）\n\n'
    + '· 今天 / 昨天会自动拉取，无需在这里填\n'
    + '· 只能拉到仓库里仍然存在的消息文件', localDateKey(new Date()));
  if (!raw) return;
  const dates = raw.split(/[\s,，;；]+/).map((s) => s.trim()).filter(Boolean);
  const bad = dates.filter((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d));
  if (bad.length) {
    showMsgTip('日期格式错误：' + bad.join('、') + '（应为 YYYY-MM-DD）', true);
    return;
  }
  await pullInbox({ extraDates: dates });
});
onClick('menuMarkKeep', () => {
  $('menu').hidden = true;
  const r = toggleKeepAtCursor(editor.el);
  if (!r.ok) { showMsgTip(r.reason, true); return; }
  showMsgTip(r.kept ? '已标记保留（★）：归档时该块会留下' : '已取消保留标记');
  void persist();
});
onClick('menuRestoreDeleted', async () => {
  $('menu').hidden = true;
  const ok = confirm('恢复已删消息？\n\n'
    + '· 只能找回「拉取窗口内」的消息：今天 / 昨天，以及断档自动补拉（最多 7 天）\n'
    + '· 更早的消息需要用「按日期补拉」指定日期\n'
    + '· 恢复后下次拉取会把这些消息重新累加进消息箱笔记');
  if (!ok) return;
  try {
    const r = await restoreDeletedIds();
    showMsgTip(r.restored
      ? '已恢复 ' + r.restored + ' 条已删消息，下次拉取会重新累加'
      : '没有可恢复的已删消息');
  } catch (e) {
    showMsgTip('恢复失败：' + ((e && e.message) || e), true);
  }
  await refreshInboxButton();
});
onClick('menuArchiveInbox', async () => {
  $('menu').hidden = true;
  let st;
  try { st = await readInboxState(); } catch (e) {
    showMsgTip('读取消息箱状态失败：' + ((e && e.message) || e), true);
    return;
  }
  if (!st.noteId || !notesCache[st.noteId] || notesCache[st.noteId].deleted) {
    showMsgTip('消息箱笔记不存在，请先拉取一次', true);
    return;
  }
  const ok = confirm('归档消息箱？\n\n'
    + '· 首行带 ★ 的消息块会保留\n'
    + '· 其余消息块整块清除，并记为「已删」（不会复活）\n'
    + '· 建议先把要留的内容首行加上 ★');
  if (!ok) return;
  let titles = {};
  try { titles = await readInboxTitles(); } catch (_) { titles = {}; }
  // 最后一次落盘放在所有 await 之后：此后同步计算 + 重载编辑区，不给吞输入留窗口
  await persist();
  const note = notesCache[st.noteId];
  if (!note || note.deleted) { showMsgTip('消息箱笔记不存在，请先拉取一次', true); return; }
  const isCurrent = currentId === note.id;
  const sel = isCurrent ? captureSelectionOffsets(editor.el) : null;
  const prevContent = note.content || '';
  const res = archiveInboxHtml(prevContent);
  const tomb = scanTombstones(res.html, st, titles);
  note.content = res.html;
  note.updatedAt = Date.now();
  if (isCurrent) { currentNote = note; editor.load(note.content); if (sel) restoreSelectionOffsets(editor.el, sel); }
  const snapshot = { ...notesCache, [note.id]: note };
  try {
    await chrome.storage.local.set({ notes: snapshot });
  } catch (e) {
    note.content = prevContent;
    if (isCurrent) editor.load(prevContent);
    showMsgTip('归档失败（存储写入失败）：' + ((e && e.message) || e), true);
    return;
  }
  notesCache = snapshot;
  try {
    await writeInboxState({
      ...tomb.state,
      noteId: note.id,
      lastPullAt: st.lastPullAt,
      lastPullError: st.lastPullError,
    });
  } catch (_) { /* 状态写失败：下次拉取的墓碑扫描会补做 */ }
  renderList($('search').value);
  if (settings && settings.ak) scheduleSync(note.id, settings, setStatus);
  showMsgTip('已归档：保留 ' + res.kept + ' 块，清除 ' + res.removed + ' 块');
});
onClick('menuResetInbox', async () => {
  $('menu').hidden = true;
  const ok = confirm('重置消息箱？\n\n'
    + '· 清空去重 / 已删记录，下次拉取从头累加\n'
    + '· 「' + INBOX_NOTE_TITLE + '」笔记的现有内容会被清空\n'
    + '· 源头仓库不会被改动（扩展只读）');
  if (!ok) return;
  let st;
  try { st = await readInboxState(); } catch (_) { st = null; }
  await persist();
  const note = st && st.noteId ? notesCache[st.noteId] : null;
  if (note && !note.deleted) {
    const isCurrent = currentId === note.id;
    const prevContent = note.content || '';
    note.content = '';
    note.updatedAt = Date.now();
    if (isCurrent) { currentNote = note; editor.load(''); }
    const snapshot = { ...notesCache, [note.id]: note };
    try {
      await chrome.storage.local.set({ notes: snapshot });
      notesCache = snapshot;
    } catch (e) {
      note.content = prevContent;
      if (isCurrent) editor.load(prevContent);
      showMsgTip('重置失败（存储写入失败）：' + ((e && e.message) || e), true);
      return;
    }
  }
  try { await resetInboxState(); } catch (e) {
    showMsgTip('重置状态失败：' + ((e && e.message) || e), true);
    return;
  }
  renderList($('search').value);
  showMsgTip('已重置消息箱，点「拉取消息」从头开始');
  await refreshInboxButton();
});

onClick('menuLog', async () => {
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
      btn.disabled = true;
      try {
        const r = await rollbackTo(s, e.at);
        if (r.safety) await addPendingSnapshot(r.safety); // 安全网快照同样顶着延迟立即显示
        showLogTip(`已回退：恢复 ${r.restored} 条`
          + (r.tombstoned ? `，删除回退后新建的 ${r.tombstoned} 条` : ''));
        // 回退已替换本地 notes：刷新内存缓存与列表，让编辑区立即反映新状态
        notesCache = await getNotes();
        renderList($('search').value);
        if (currentId && notesCache[currentId]) await selectNote(currentId);
        else {
          const notes = Object.values(notesCache).sort((a, b) => b.updatedAt - a.updatedAt);
          if (notes.length) await selectNote(notes[0].id);
        }
      } catch (err) {
        showLogTip('回退失败：' + (err && err.message ? err.message : err), true);
      }
      btn.disabled = false;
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
  renderList($('search').value);
});

(async () => {
  // 一次性彻底清空（v0.3.0 重置）：本地 + 云端全部数据，每个版本只执行一次。
  // 必须放在最前面——在任何同步/备份之前，防止旧数据被重新推上云。
  // 执行权在 SW：页面只发消息、不再本地直跑 oneTimeWipe——
  // 页面与 SW 各持一个 sync.js 模块实例，两边同时跑会并发双清空、
  // 交叉 remove(['notes']) 把刚写入的笔记删掉（2026-10-17 修启动竞态）。
  // P1 修复（2026-10-18）：该消息已改为【只等待、不触发】——清空执行权收敛到
  // onInstalled(update)/onStartup，页面加载不再触发清空（旧语义是漏戳误清的
  // 放大面，QA 实证 1/5）；若在途清空刚好在进行，消息会等待其完成再返回
  // （wipedNow 据此置位）；过期戳数据将存活到下次浏览器启动才清——宁可晚清，
  // 不可误清。本页逻辑无需配合改动：wipedNow 与下方 resetStampAt<10min 的
  // postWipe 判断在新语义下仍正确（等待中的清空完成会回 wiped:true；
  // 更早完成的由 resetStampAt 兜底）。
  // 云端清理失败 / SW 无响应：整体跳过（本地不动），onStartup / 下次打开自动重试
  let wipedNow = false;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'one-time-wipe' });
    wipedNow = !!(res && res.wiped);
  } catch (_) { /* 断网等情况：保持原样，下次重试 */ }
  // 自动快照定时器自愈（v0.5.22）：扩展更新/SW 冷启动偶发导致 alarm 丢失，
  // 页面启动是最可靠的"用户回来了"信号，请 SW 重建定时器并按需补跑快照。
  // 这里不发任何云端请求、不直接写云——闸门与留痕全在 SW（见 background.js）
  try {
    const p = chrome.runtime.sendMessage({ type: 'ensure-alarms' });
    if (p && typeof p.catch === 'function') p.catch(() => { /* SW 未就绪不影响本地 */ });
  } catch (_) { /* 同上 */ }
  await loadSettings();
  notesCache = await getNotes();
  // 启动时清洗全部笔记内容（历史脏内容/外来浮层自动修复），有改动则落盘
  let dirty = false;
  for (const n of Object.values(notesCache)) {
    const raw = n.content || '';
    const clean = sanitizeContent(raw, { thumbImg: true });
    if (clean !== raw) {
      n.content = clean;
      n.updatedAt = Date.now();
      dirty = true;
    }
  }
  if (dirty) await chrome.storage.local.set({ notes: { ...notesCache } });
  // 图片原图 GC：回收已删除/已替换笔记中不再被引用的 img:<id> 存储键，避免无限膨胀
  try {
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
  // 先尝试从七牛恢复（即使本地被清空也能拉回），再决定是否新建空白笔记。
  // 网络类操作全部容错：同步/备份失败绝不能阻断 UI 初始化（本地优先）
  if (settings && settings.ak) {
    // 拉取先行（跨浏览器数据安全）：「本地权威覆盖」语义下，没拉过就推会把云端
    // 索引覆写成本地子集。启动时先拉取并落 lastPullAt，后续推送才放行
    // （sync.js 的 ensurePulled 同款闸门把关 pushAll/scheduleSync）。
    // 拉取可达（含云端无索引的 404）才落戳；网络失败不落，下次启动重试
    // 刚清空过的首次打开（本次刚清 / 10 分钟内被 SW 或另一入口清过）仍跳过拉取：
    // 源头索引此时已为空，但七牛 CDN 边缘仍可能 Serve 陈旧副本——实测覆写后仍能
    // 把已打成墓碑的笔记按旧内容拉回，导致"清了还有"。但【从未拉取过】的浏览器
    // （新装/换机）不在此列——它本地是空的，拉取只会带入数据、不可能复活旧数据，
    // 这正是"换个浏览器数据拉不到"的修复点
    let pulledOk = false; // 本浏览器是否已确认拉取过（决定能否写云端：备份等）
    try {
      const pulled = await chrome.storage.local.get('lastPullAt');
      const stampAt = (await chrome.storage.local.get('resetStampAt')).resetStampAt || 0;
      const postWipe = wipedNow || Date.now() - stampAt < 10 * 60 * 1000;
      pulledOk = !pulled.lastPullAt || !postWipe ? false : true;
      if (!pulled.lastPullAt || !postWipe) {
        const st = await pullSync(settings, () => renderList($('search').value));
        if (st !== 'error') { await chrome.storage.local.set({ lastPullAt: Date.now() }); pulledOk = true; }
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
  // 墓碑回收：清空/删除后可能从云端并入带 deleted 标记的空笔记，本地直接剔除
  const dead = Object.keys(notesCache).filter((id) => notesCache[id] && notesCache[id].deleted);
  if (dead.length) {
    for (const id of dead) delete notesCache[id];
    await chrome.storage.local.set({ notes: { ...notesCache } });
  }
  const notes = Object.values(notesCache).sort((a, b) => b.updatedAt - a.updatedAt);
  if (notes.length === 0) await newNote();
  else await selectNote(notes[0].id);
  // 消息箱（v0.6.0）：清理旧消息面板遗留键 + 刷新按钮提示；已配置仓库时启动自动拉一次。
  // 自动拉取放页面侧（不放 SW）：追加必须与页面 notesCache / persist 串行，
  // 且与开窗的 GitHub 全量备份并列、互不阻塞（不 await）。
  try {
    await cleanupLegacyKeys();
    await refreshInboxButton();
    const cfg = await getMessagesConfig();
    if (cfg.repo) void pullInbox({ auto: true });
  } catch (_) { /* 消息箱初始化失败不阻塞启动 */ }
})();
