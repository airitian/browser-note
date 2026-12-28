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
//  4) 按标记切段而非整块正则：同 div 双标记、</div > 变体、孤立标记都逐段处理。
export const HIDDEN_INBOX_TITLE = '📥 消息箱';
export const HIDDEN_REG_TITLE = '📝 注册记录';
// 是否隐藏笔记标题（消息箱/注册记录），同步层据此走块级合并
export function isHiddenTitle(title) { return title === HIDDEN_INBOX_TITLE || title === HIDDEN_REG_TITLE; }
const TITLE_KIND = { [HIDDEN_INBOX_TITLE]: 'msg', [HIDDEN_REG_TITLE]: 'reg' };
const MARKER_RE = /<!--\s*(msg|reg):([A-Za-z0-9][A-Za-z0-9_.-]{0,119})\s*-->/g;
const DIV_TAG_RE = /<\/?div\b[^>]*>/gi;

// 按标记切段解析（不再要求字面 <div>…</div> 整块匹配）：
// - 两标记同 div（用户编辑/同步合并）时逐段成块，删一条不串另一条；
// - 容忍 <div 属性>、</div > 等格式变体（与展示/删除层同口径）；
// - 孤立标记（无包裹 div）也成块。
// 每块返回归一化独立 html（追加用）与原文可删区间 [segStart, segEnd)：
// 独占包裹 div 时区间含整个 div；与他块共用 div 时只占本标记区段，不动包裹层。
function parseBlocks(html) {
  const s = String(html == null ? '' : html);
  const markers = [...s.matchAll(MARKER_RE)];
  const divTags = [...s.matchAll(DIV_TAG_RE)].map((t) => ({
    start: t.index, end: t.index + t[0].length, close: /^<\/div/i.test(t[0]),
  }));
  return markers.map((m, i) => {
    const markerStart = m.index;
    const markerEnd = markerStart + m[0].length;
    const nextMarker = i + 1 < markers.length ? markers[i + 1].index : Infinity;
    // 向前找包裹 div（未闭合的最近 <div>），向后按深度找其闭合标签
    const stack = [];
    for (const t of divTags) {
      if (t.start >= markerStart) break;
      if (t.close) stack.pop(); else stack.push(t);
    }
    const wrapper = stack.length ? stack[stack.length - 1] : null;
    let wrapperClose = null;
    if (wrapper) {
      let depth = 0;
      for (const t of divTags) {
        if (t.start < markerEnd) continue;
        if (t.close) { if (depth === 0) { wrapperClose = t; break; } depth--; }
        else depth++;
      }
    }
    const contentEnd = Math.min(nextMarker, wrapperClose ? wrapperClose.start : s.length);
    const content = s.slice(markerEnd, contentEnd);
    // 包裹 div 内标记数 >1 时本块只占区段；独占时删整 div
    const shared = wrapper && markers.some((x) => x.index !== markerStart
      && x.index > wrapper.start && (!wrapperClose || x.index < wrapperClose.start));
    return {
      kind: m[1], id: m[2],
      html: '<div>' + m[0] + content + '</div>',
      segStart: wrapper && !shared ? wrapper.start : markerStart,
      segEnd: wrapper && !shared && wrapperClose ? wrapperClose.end : contentEnd,
    };
  });
}

// 纯函数：按块标记合并两份隐藏笔记 HTML。
// preferRemote=true 表示远端较新（以远端为 base）。返回 { content, changed }，changed 相对 localHtml。
export function mergeHiddenContent(localHtml, remoteHtml, { preferRemote = false, dropIds = null } = {}) {
  const l = String(localHtml == null ? '' : localHtml);
  const r = String(remoteHtml == null ? '' : remoteHtml);
  const lBlocks = parseBlocks(l);
  const rBlocks = parseBlocks(r);
  const baseHtml = preferRemote ? r : l;
  const baseBlocks = preferRemote ? rBlocks : lBlocks;
  const otherBlocks = preferRemote ? lBlocks : rBlocks;
  // 目标 kind 以 base 首块为准（base 空则看另一侧）：异类块（msg 笔记里混入 reg 等）
  // 不从另一侧串入，base 里已有的异类块原样保留不猜
  const targetKind = (baseBlocks[0] || otherBlocks[0] || {}).kind || '';
  if (!targetKind) return { content: l, changed: false };
  const drop = dropIds && dropIds.size ? dropIds : null;
  // base 侧：墓碑块与重复 id 后续块移除（区间从后往前删防偏移）
  const seen = new Set();
  const removals = [];
  for (const b of baseBlocks) {
    if (b.kind !== targetKind) continue;
    if ((drop && drop.has(b.id)) || seen.has(b.id)) removals.push(b);
    else seen.add(b.id);
  }
  let out = baseHtml;
  for (const b of removals.sort((a, b2) => b2.segStart - a.segStart)) {
    out = out.slice(0, b.segStart) + out.slice(b.segEnd);
  }
  // 另一侧独有块追加（同 id 保留 base 较新版；墓碑/异类不吸收）
  for (const b of otherBlocks) {
    if (b.kind !== targetKind || seen.has(b.id) || (drop && drop.has(b.id))) continue;
    seen.add(b.id);
    out += b.html;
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
