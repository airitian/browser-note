// 代码 / JSON 块支持：JSON 美化 + 语法高亮 + HTML 转义。
// 纯函数、零外部依赖；产出的 HTML 只含 <pre><code><span class="j-*">，
// 交由 sanitizeContent 白名单清洗（span 的 j-* 类名在 pre/code 内会被保留）。

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// 无损 JSON 解析：JSON.parse+stringify 往返会静默改数据——1e999 变 null、
// 重复键只剩后者、-0 变 0、大整数丢精度。存密钥/配置类 JSON 时这是数据损坏。
// 这里手写递归下降解析，任一处往返不无损就抛错，prettyJson 据此放弃美化、
// 调用方按普通代码块原样保留原文。
function parseJsonLossless(s) {
  let i = 0;
  const fail = () => { throw new Error('lossy-or-invalid'); };
  const ws = () => { while (i < s.length && ' \t\n\r'.includes(s[i])) i++; };
  function parseString() {
    const m = /^"(?:\\.|[^"\\])*"/.exec(s.slice(i));
    if (!m) fail();
    i += m[0].length;
    return JSON.parse(m[0]); // 字符串本身往返无损（转义形式变化不算数据变化）
  }
  function parseNumber() {
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(s.slice(i));
    if (!m) fail();
    const tok = m[0];
    i += tok.length;
    const v = Number(tok);
    if (!Number.isFinite(v)) fail(); // 1e999 → Infinity → stringify 变 null
    if (Object.is(v, -0)) fail(); // -0 → stringify 变 0
    if (/^-?\d+$/.test(tok)) {
      // 大整数精度：与 BigInt 精确值比对，不一致即丢精度
      try { if (BigInt(tok) !== BigInt(v)) fail(); } catch (_) { fail(); }
    } else if (tok.replace(/[-+.eE]/g, '').replace(/^0+/, '').length > 17) {
      fail(); // 小数有效数字超 double 精度，往返大概率改值，宁可不美化
    }
    return v;
  }
  function parseValue(depth) {
    if (depth > 500) fail(); // 防深层嵌套爆栈
    ws();
    const c = s[i];
    if (c === '{') {
      i++; ws();
      // 无原型对象：普通 {} 上 obj['__proto__']= 会改原型而非加字段，
      // stringify 后该键静默消失，违反无损承诺
      const obj = Object.create(null);
      const keys = new Set();
      if (s[i] === '}') { i++; return obj; }
      for (;;) {
        ws();
        const k = parseString();
        if (keys.has(k)) fail(); // 重复键：stringify 只剩后者
        keys.add(k);
        ws(); if (s[i] !== ':') fail(); i++;
        obj[k] = parseValue(depth + 1);
        ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === '}') { i++; return obj; }
        fail();
      }
    }
    if (c === '[') {
      i++; ws();
      const arr = [];
      if (s[i] === ']') { i++; return arr; }
      for (;;) {
        arr.push(parseValue(depth + 1));
        ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === ']') { i++; return arr; }
        fail();
      }
    }
    if (c === '"') return parseString();
    if (s.startsWith('true', i)) { i += 4; return true; }
    if (s.startsWith('false', i)) { i += 5; return false; }
    if (s.startsWith('null', i)) { i += 4; return null; }
    return parseNumber();
  }
  const v = parseValue(0);
  ws();
  if (i !== s.length) fail();
  return v;
}

// 尝试把文本解析为 JSON 并美化（2 空格缩进）；非 JSON、或美化会改数据时返回 null。
// 只接受对象/数组开头，避免把 "42" / "true" / "hello" 这类误判成 JSON。
export function prettyJson(text) {
  const s = String(text || '').trim();
  if (!s || (s[0] !== '{' && s[0] !== '[')) return null;
  try {
    return JSON.stringify(parseJsonLossless(s), null, 2);
  } catch (_) {
    return null;
  }
}

// JSON 语法高亮：把美化后的 JSON 字符串转成带 <span class="j-*"> 的 HTML（文本已转义）。
// 缩进/换行原样保留（外层 <pre> 的 white-space:pre 生效）。
export function highlightJson(s) {
  const src = String(s || '');
  // 字符串 / 数字 / 布尔 / null / 结构符号
  const re = /("(?:\\.|[^"\\])*")|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false)\b|\b(null)\b|([{}\[\],:])/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(src)) !== null) {
    out += escapeHtml(src.slice(last, m.index));
    last = re.lastIndex;
    if (m[1] !== undefined) {
      // 字符串：后面跟冒号 → key，否则 → value
      const colon = /^\s*:/.exec(src.slice(re.lastIndex));
      if (colon) {
        out += '<span class="j-key">' + escapeHtml(m[1]) + '</span>';
        // 必须同时推进 re.lastIndex，否则冒号会被下一轮 punc 分支二次匹配 → 渲染成 "::"
        re.lastIndex += colon[0].length;
        last = re.lastIndex;
        out += '<span class="j-punc">:</span>';
      } else {
        out += '<span class="j-str">' + escapeHtml(m[1]) + '</span>';
      }
    } else if (m[2] !== undefined) {
      out += '<span class="j-num">' + escapeHtml(m[2]) + '</span>';
    } else if (m[3] !== undefined) {
      out += '<span class="j-bool">' + escapeHtml(m[3]) + '</span>';
    } else if (m[4] !== undefined) {
      out += '<span class="j-null">' + escapeHtml(m[4]) + '</span>';
    } else if (m[5] !== undefined) {
      out += '<span class="j-punc">' + escapeHtml(m[5]) + '</span>';
    }
  }
  out += escapeHtml(src.slice(last));
  return out;
}

// 生成 JSON 代码块 HTML（美化 + 高亮）；非 JSON 返回 null。
export function jsonBlockHtml(text) {
  const pretty = prettyJson(text);
  if (pretty == null) return null;
  return '<pre><code>' + highlightJson(pretty) + '</code></pre>';
}

// 生成普通代码块 HTML（原文转义，等宽展示，不做高亮）。
export function codeBlockHtml(code) {
  return '<pre><code>' + escapeHtml(code == null ? '' : code) + '</code></pre>';
}

export { escapeHtml };
