// 内容清洗（白名单制）：只保留安全元素与属性，外来浮层/样式/脚本/外链图片一律拦掉
// 重点拦 <style>——粘贴进来的样式标签会给整个页面注入背景色/隐藏规则，导致整窗变黑且点不动
const KEEP_TAGS = new Set(['DIV', 'P', 'BR', 'SPAN', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE',
  'UL', 'OL', 'LI', 'A', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'CODE', 'BLOCKQUOTE', 'HR', 'IMG', 'FONT']);
const DROP_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'IFRAME', 'OBJECT', 'EMBED', 'VIDEO', 'AUDIO',
  'SOURCE', 'SVG', 'MATH', 'CANVAS', 'FORM', 'INPUT', 'BUTTON', 'SELECT', 'TEXTAREA', 'META', 'NOSCRIPT',
  'TEMPLATE', 'APPLET', 'MARQUEE', 'DIALOG']);

// 代码块内 JSON 高亮 span 的类名白名单：仅这些类名会在 pre/code 内被保留，其余一律剥掉
const CODE_TOKEN_CLASSES = new Set(['j-key', 'j-str', 'j-num', 'j-bool', 'j-null', 'j-punc']);

// 行内样式白名单：粘贴保留字体样式时，只放行这些字形相关 CSS 属性
// （粗体/斜体/下划线/删除线/颜色/背景色/字号/字体/对齐/行高）。
// 安全核心：position/display/z-index/opacity/transform/width/height/visibility/float
// 等布局属性一律不放行——外来样式一旦能改布局，就能做浮层遮挡/隐藏欺骗
// （历史事故：旧版把整个 <style> 放进来的页面能把窗口搞黑且点不动）。
// 宁可丢样式，不可放行：白名单外的属性对用户只是"样式没保留"，对安全是零风险
const SAFE_STYLE_PROPS = new Set(['color', 'background-color', 'font-size', 'font-weight',
  'font-style', 'text-decoration', 'font-family', 'text-align', 'line-height']);

// 笔记内图片的展示样式：小缩略图（点击灯箱看原图）。文章图片不缩小，仍走 max-width:100%
export const NOTE_IMG_STYLE = 'max-width:200px;max-height:160px;width:auto;height:auto;cursor:zoom-in;border-radius:4px;vertical-align:bottom;';

// opts.allowRemoteImg：放行 http(s) 远程图片。
// 笔记编辑默认 false（粘贴防护：只认我们自己生成的 data: 图片）；
// 文章阅读传 true——文章由用户自己发布到七牛，远程图片应正常渲染
// opts.thumbImg：笔记场景传 true——图片以小缩略图展示，点击灯箱放大看原图；文章场景不缩小
export function sanitizeContent(html = '', opts = {}) {
  const allowRemoteImg = !!opts.allowRemoteImg;
  const thumbImg = !!opts.thumbImg;
  const box = document.createElement('div');
  box.innerHTML = html || '';
  box.querySelectorAll('*').forEach((el) => {
    // mXSS 防御：SVG/MathML 等 foreign content 整体剥离，不解包、不保留子节点。
    // 原因有二：① foreign 元素的 tagName 保留原始大小写（svg/script/style 等小写），
    // 与下面大写白名单/黑名单比对会全部落空，旧版会把 <svg> 解包、把其子节点
    // （含小写 script/style/animate 等）提升进笔记 DOM；② foreign content 的
    // 解析规则与 HTML 不同，sanitize 时在 div 上下文里看似无害的结构，序列化后
    // 在别的上下文重解析可能变异成可执行标记（mutation XSS），白名单逐个过滤
    // 挡不住解析差异。笔记不需要 SVG/MathML，整棵丢弃是最稳妥的口径。
    if (el.namespaceURI && el.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
      el.remove();
      return;
    }
    // 纵深防御：tagName 统一大写再比对，不依赖解析器给的大小写
    const tag = String(el.tagName || '').toUpperCase();
    // 危险元素整体移除
    if (DROP_TAGS.has(tag)) {
      el.remove();
      return;
    }
    // 白名单外容器：解包保留文字内容
    if (!KEEP_TAGS.has(tag)) {
      const parent = el.parentNode;
      if (parent) {
        while (el.firstChild) parent.insertBefore(el.firstChild, el);
        parent.removeChild(el);
      }
      return;
    }
    // 先取出需要放行的属性，再剥掉全部属性
    // trim 后再判 scheme：' https://…' 前导空格、大写 DATA:/HTTPS: 都是合法写法，
    // 旧版直接 startsWith/正则会把这类图片与链接误剥。比对统一小写，保留 trim 后的原值
    const src = (el.getAttribute('src') || '').trim();
    const href = (el.getAttribute('href') || '').trim();
    // data-orig-id 也必须在剥属性之前取出（指向独立原图；缩略图 + 懒加载机制）
    const origId = el.getAttribute('data-orig-id') || '';
    // class 也需在剥属性前取出（代码块内 JSON 高亮 span 的 j-* 类名要保留）
    const cls = el.getAttribute('class') || '';
    // style 同样先取后剥：粘贴保留字体样式（之后按 SAFE_STYLE_PROPS 白名单重组）
    const style = el.getAttribute('style') || '';
    [...el.attributes].forEach((a) => el.removeAttribute(a.name));
    if (tag === 'IMG') {
      // 默认只保留 data: 图片；文章场景额外放行 http(s) 远程图片
      // data:image/svg+xml 拒绝：SVG 是可带脚本的文档而非位图，单独打开原图风险口径不同
      if ((!src.toLowerCase().startsWith('data:image/') || /^data:image\/svg\+xml[;,]/i.test(src))
        && !(allowRemoteImg && /^https?:\/\//i.test(src))) {
        el.remove();
        return;
      }
      el.setAttribute('src', src);
      // 保留指向独立原图的指针（缩略图 + 懒加载原图机制）
      if (origId) el.setAttribute('data-orig-id', origId);
      // 笔记图片：小缩略图展示；文章图片：常规自适应宽度。
      // IMG 的 style 由本分支逻辑覆写——缩略图尺寸/灯箱指针才是权威，
      // 不被上面的行内样式白名单结果污染
      el.setAttribute('style', thumbImg ? NOTE_IMG_STYLE : 'max-width:100%;height:auto;');
      el.setAttribute('alt', '');
    } else if (tag === 'A') {
      if (/^https?:\/\//i.test(href)) {
        el.setAttribute('href', href);
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer');
      }
    } else if (tag === 'SPAN' && CODE_TOKEN_CLASSES.has(cls) && el.closest('pre, code')) {
      // 代码块内的 JSON 高亮 token：仅保留白名单类名（其余 span 类一律剥掉）
      el.setAttribute('class', cls);
    }
    // 行内字体样式白名单（IMG 除外，其 style 已由上面分支覆写）：
    // 只放行 SAFE_STYLE_PROPS 内的属性，无存活声明则不设 style
    if (tag !== 'IMG') {
      const safeStyle = filterSafeStyle(style);
      if (safeStyle) el.setAttribute('style', safeStyle);
    }
  });
  // 纯文本 URL 自动转为可点击链接（笔记/文章共用，见下方 linkifyText）：
  // 粘贴/保存进来的裸 http(s) 地址原本只是普通文字、点不动——这里统一包成 <a>，
  // 与上方 <A> 分支同款（http(s) + target/rel），由页面端 click 委托打开浏览器
  linkifyText(box);
  return box.innerHTML;
}

// 纯文本 URL 自动链接化：仅在"文本节点"上作业，已存在的 <a> 与 <pre>/<code> 代码块
// 内不处理（保留代码字面量，避免把代码里的 http 字符串误变链接）。
// 结尾标点/括号按中文笔记习惯剥离（句末句号、包裹括号等），不让标点被吞进 href。
// 生成的 <a> 与 sanitizeContent 的 <A> 分支一致，统一由页面端事件委托打开。
const LINKIFY_RE = /https?:\/\/[^\s<>"'（），、。；：！？」』】]+/gi;
function linkifyText(root) {
  if (!root) return;
  // 迭代遍历（显式栈）：粘贴上万层嵌套 div 时递归 walk 会爆栈，
  // RangeError 后整篇笔记 load 失败。先收集文本节点再逐个处理，
  // 处理中替换节点不影响已收集的其余节点。
  const textNodes = [];
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 1) {
        const tag = child.tagName;
        // 已链接 / 代码块：整棵跳过，既不重复包裹也不破坏代码字面量
        if (tag === 'A' || tag === 'PRE' || tag === 'CODE') continue;
        stack.push(child);
      } else if (child.nodeType === 3) {
        textNodes.push(child);
      }
    }
  }
  for (const child of textNodes) {
    {
        // 文本节点的父链上有 pre/code/a 时跳过（closest 在已剥离属性的干净树上仍有效）
        if (child.parentNode && child.parentNode.closest
          && child.parentNode.closest('pre, code, a')) continue;
        const text = child.textContent;
        if (!text || !LINKIFY_RE.test(text)) continue;
        LINKIFY_RE.lastIndex = 0;
        const frag = document.createDocumentFragment();
        let last = 0, m;
        while ((m = LINKIFY_RE.exec(text)) !== null) {
          const raw = m[0];
          const url = trimTrailingPunct(raw);
          const start = m.index;
          const end = start + url.length; // 结尾标点被剥时 end < 原匹配长度，标点留在后续文本节点
          if (start > last) frag.appendChild(document.createTextNode(text.slice(last, start)));
          if (url.length) {
            const a = document.createElement('a');
            a.setAttribute('href', url);
            a.setAttribute('target', '_blank');
            a.setAttribute('rel', 'noopener noreferrer');
            a.textContent = url;
            frag.appendChild(a);
          }
          last = end;
        }
        if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
        if (child.parentNode) child.parentNode.replaceChild(frag, child);
    }
  }
}

// 剥离 URL 结尾的常见标点：ASCII 句读 .,;:!?（重复剥，容错多写）与不成对的 ASCII 右括号
// （成对出现的右括号视为 URL 一部分，如 Wikipedia 消歧义页 example_(disambiguation)）
function trimTrailingPunct(url) {
  let u = url;
  let changed = true;
  while (changed) {
    changed = false;
    if (/[.,;:!?]$/.test(u)) { u = u.slice(0, -1); changed = true; }
    // 不成对的右括号类一律剥：[见 https://a.com/x] 的 ]、{https://a.com/x} 的 }
    else if (/[)\]}]$/.test(u)) {
      const open = { ')': '(', ']': '[', '}': '{' }[u[u.length - 1]];
      const opens = u.split(open).length - 1;
      const closes = u.split(u[u.length - 1]).length - 1;
      if (closes > opens) { u = u.slice(0, -1); changed = true; }
    }
  }
  return u;
}

// 解析行内 style 字符串，逐条过滤后重组：
//   1) 属性名（小写化后）必须在 SAFE_STYLE_PROPS 内
//   2) value 含 url( / expression( / javascript: 的整条丢弃——CSS 注入向量
//   3) 无存活声明返回空串（调用方据此不设 style 属性）
// 历史事故：旧版粘贴一律走纯文本，从别处复制的加粗/颜色等字体样式全部丢失
function filterSafeStyle(style) {
  if (!style) return '';
  const out = [];
  for (const decl of style.split(';')) {
    const idx = decl.indexOf(':');
    if (idx <= 0) continue; // 无冒号或空属性名：非法声明，丢弃
    const prop = decl.slice(0, idx).trim().toLowerCase();
    const value = decl.slice(idx + 1).trim();
    if (!SAFE_STYLE_PROPS.has(prop) || !value) continue;
    if (/url\(|expression\(|javascript:/i.test(value)) continue;
    // 隐藏文字样式拒绝：color:transparent / 全透明 rgba / font-size:0 让文字
    // 看不见但仍存在（内容欺骗/误读），粘贴保留字体样式不需要这类声明
    const vLow = value.toLowerCase().replace(/\s+/g, '');
    if ((prop === 'color' || prop === 'background-color')
      && (vLow === 'transparent' || /^rgba\(\d+,\d+,\d+,0(?:\.0+)?\)$/.test(vLow))) continue;
    if (prop === 'font-size' && /^0(?:\.0+)?(?:px|em|rem|%|pt)?$/.test(vLow)) continue;
    out.push(prop + ':' + value);
  }
  return out.join(';');
}

// 编辑器封装：contenteditable 的加载（经 sanitize）/ 取内容 / 输入回调
export class Editor {
  constructor(el) {
    this.el = el;
  }

  load(html = '') {
    this.el.innerHTML = sanitizeContent(html, { thumbImg: true });
  }

  getContent() {
    return this.el.innerHTML;
  }

  onChange(cb) {
    this.el.addEventListener('input', cb);
  }
}
