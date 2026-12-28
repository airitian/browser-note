// 隐藏笔记（📥 消息箱 / 📝 注册记录）块级合并（v0.7.4，走查第 6 条）
//
// 为什么需要：两篇隐藏笔记在七牛 / 实时快照 / GitHub 备份里都是「整篇 LWW」——
// updatedAt 大的一侧整篇覆盖另一侧。两台设备在互相同步前各拉到了不同消息
// （或各登记了不同记录）时，后推送的一方会把另一侧新增的块整篇抹掉。
// 这里按 <!-- msg:id --> / <!-- reg:id --> 块标记做并集合并：
//   - 两侧独有的块都保留（以较新侧为 base，把另一侧独有的块追加到末尾）；
//   - 同 id 冲突（用户编辑过同一条消息 / 记录）以较新侧（updatedAt 大）的块为准；
//   - 墓碑 id（dropIds）一律剔除，防止另一台设备还没同步到删除时把已删块带回来。
//
// 设计约束：
//  1) 纯字符串 + 正则实现，不依赖 DOM：本模块同时被页面与 Service Worker（无 document）引用。
//  2) 只处理标题为两篇专用标题的隐藏笔记；普通笔记仍走整篇 LWW。
//  3) 自由文本（块外内容）以 base（较新侧）为准，不尝试合并两侧不同的自由文本。
//  4) 块内没有嵌套 <div>（消息/记录正文都先转义再以 <br> 分行），非贪婪匹配到首个 </div> 即块尾。
export const HIDDEN_INBOX_TITLE = '📥 消息箱';
export const HIDDEN_REG_TITLE = '📝 注册记录';
const TITLE_KIND = { [HIDDEN_INBOX_TITLE]: 'msg', [HIDDEN_REG_TITLE]: 'reg' };
const BLOCK_SRC = '<div>\\s*<!--\\s*(msg|reg):([A-Za-z0-9][A-Za-z0-9_.-]{0,119})\\s*-->[\\s\\S]*?<\\/div>';

export function isHiddenTitle(title) {
  return Object.prototype.hasOwnProperty.call(TITLE_KIND, String(title == null ? '' : title));
}

function parseBlocks(html) {
  const s = String(html == null ? '' : html);
  const list = [];
  const re = new RegExp(BLOCK_SRC, 'g');
  let m;
  while ((m = re.exec(s)) !== null) list.push({ kind: m[1], id: m[2], html: m[0] });
  return list;
}

// 纯函数：按块标记合并两份隐藏笔记 HTML。
// preferRemote=true 表示远端较新（以远端为 base）。返回 { content, changed }，changed 相对 localHtml。
export function mergeHiddenContent(localHtml, remoteHtml, { preferRemote = false, dropIds = null } = {}) {
  const l = String(localHtml == null ? '' : localHtml);
  const r = String(remoteHtml == null ? '' : remoteHtml);
  const lBlocks = parseBlocks(l);
  const rBlocks = parseBlocks(r);
  const lk = lBlocks.length ? lBlocks[0].kind : '';
  const rk = rBlocks.length ? rBlocks[0].kind : '';
  // 两种标记混在同一篇（异常数据）不猜：交给整篇 LWW
  if (lk && rk && lk !== rk) return { content: l, changed: false };
  if (!lBlocks.length && !rBlocks.length) return { content: l, changed: false };

  const baseHtml = preferRemote ? r : l;
  const baseBlocks = preferRemote ? rBlocks : lBlocks;
  const otherBlocks = preferRemote ? lBlocks : rBlocks;
  const seen = new Set(baseBlocks.map((b) => b.id));
  let out = baseHtml;
  for (const b of otherBlocks) {
    if (seen.has(b.id)) continue; // 同 id：保留 base（较新侧）的版本
    seen.add(b.id);
    out += b.html;
  }
  if (dropIds && dropIds.size) {
    out = out.replace(new RegExp(BLOCK_SRC, 'g'), (whole, _kind, id) => (dropIds.has(id) ? '' : whole));
  }
  return { content: out, changed: out !== l };
}

// 块判定：标题是两篇专用标题之一，且正文含对应标记
function hiddenKindOf(note) {
  if (!note || typeof note !== 'object') return '';
  const kind = TITLE_KIND[String(note.title || '')];
  if (!kind) return '';
  const marker = kind === 'msg' ? /<!--\s*msg:/ : /<!--\s*reg:/;
  return marker.test(String(note.content || '')) ? kind : '';
}

// 合并一对同 id 隐藏笔记（均为非删除状态）。
// 返回 { note, changed }；不是可合并的隐藏笔记（普通笔记 / 标题不同 / 类型不同 / 任一侧是墓碑）返回 null，
// 调用方继续走原有整篇 LWW。
export function mergeHiddenNote(localNote, remoteNote, dropIds = null) {
  if (!localNote || !remoteNote || localNote.deleted || remoteNote.deleted) return null;
  if (localNote.id !== remoteNote.id) return null;
  const lk = hiddenKindOf(localNote);
  if (!lk || lk !== hiddenKindOf(remoteNote)) return null;
  const lAt = Number(localNote.updatedAt) || 0;
  const rAt = Number(remoteNote.updatedAt) || 0;
  const preferRemote = rAt > lAt;
  const { content } = mergeHiddenContent(localNote.content || '', remoteNote.content || '', { preferRemote, dropIds });
  const base = preferRemote ? remoteNote : localNote;
  const note = { ...base, content, updatedAt: Math.max(lAt, rAt), deleted: false };
  // 内容相对本地有变化，或远端较新（元数据按 LWW 应取远端）时返回 changed=true
  return { note, changed: preferRemote || content !== (localNote.content || '') };
}

// 收集隐藏笔记的墓碑 id（消息箱 deletedIds + 注册记录 deletedIds）。
// 只在合并时使用；读不到存储时返回空集合（退化为纯并集）。
export async function readHiddenDropIds() {
  const ids = new Set();
  try {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return ids;
    const r = await chrome.storage.local.get(['messageInbox', 'registerRecords']);
    const mi = r && r.messageInbox;
    const rr = r && r.registerRecords;
    for (const list of [mi && mi.deletedIds, rr && rr.deletedIds]) {
      if (!Array.isArray(list)) continue;
      for (const id of list) if (typeof id === 'string' && id) ids.add(id);
    }
  } catch (_) { /* 读取失败：无墓碑可用，不阻断合并 */ }
  return ids;
}
