// GitHub 私有仓库全量备份兜底（v0.5.23）：本地之外的第三副本。
// 笔记文件为 Markdown（notes/<id>.md），元数据放 YAML front matter；
// index.json / meta.json 仍是 JSON，原图仍是 assets/<imgId>。
//
// 设计约束（评审 8 冲突逐条规避，改动前务必读完）：
//  1) 本期没有删除入口：deleteNote() 在现有代码里零调用。仓库是「当前全量」镜像，
//     历史靠 git 提交；不做墓碑物理删、不做删除同步。
//  2) 令牌/配置/状态一律放独立 storage key（githubBackup / githubBackupStatus /
//     githubBackupLastFullDate / githubBackupPullOkAt），绝不并入 settings——
//     设置页 saveSettings 构造固定五字段整体覆盖，并入会被擦掉；SW 的
//     getSnapshotSettings() 对 ak 空有 disabled 语义，也不能被牵连。
//  3) 去重比对排除 meta.json：设备标识/备份时刻天然不同，纳入比对会让两台设备
//     同日互刷空提交。只比对 notes/*.md + index.json + assets/* 的内容 SHA。
//     日期戳用独立 UTC 自然日键，不复用 lastBackup（那是 24h 滚动且失败也标戳）。
//  4) 触发入口：v0.5.23 原始约束是「绝不实现保存即推，只有手动 + 每日首开」；
//     2026-12-25 用户明确要求放宽为「开窗一次 + 关窗一次」，由 background.js 的
//     triggerWindowBackup 触发。仍然不做「每次编辑保存即推」。open/close 不走
//     UTC 日期去重（每次都跑一次比对流程），但 tree 比对零差异依旧不产生提交
//     （幂等，不会刷出空 commit）；成功后仍写日期戳，会抑制当天多余的 daily。
//  5) MV3 生命周期：Git Data 流程一律在 SW 内执行。页面触发走 sendResponse
//     异步通道让 SW 保持存活；SW 内的开窗/关窗触发（background.js 的
//     triggerWindowBackup）直接调用，靠 ghFetch 连续 fetch 重置空闲计时器，
//     被回收时状态停在 running。失败不标日期，下次打开自动重试。
//  6) host_permissions 新增 https://api.github.com/*（见 manifest.json）。
//  7) 原图存 img:<id>（data URL 字符串），提交为 assets/<id>，恢复时直接映射回
//     同名键。storage.local 只有 10MB 配额且已发生过 QUOTA_EXCEEDED，单文件/
//     总量超限就跳过并在状态里注明篇名与原因，绝不让整体备份崩掉。
//  8) 配置独立表单 + 独立保存按钮 + 独立校验：type=password 不回显已存令牌，
//     保存时 GET /repos/{owner}/{repo} 校验 private===true（见 validateRepo）。
//
// 令牌安全：fine-grained PAT 只授权该仓库 Contents 读写；只存 chrome.storage.local
// 的独立键，禁止写进 config.js 或任何入库文件；日志/提交信息/状态里都没有令牌。
import { getNotes, getSettings, writeNotesMerged, cloudTargetKey } from './storage.js';
import { fetchWithTimeout } from './qiniu.js';

const API_ROOT = 'https://api.github.com';
const CONFIG_KEY = 'githubBackup';
const STATUS_KEY = 'githubBackupStatus';
const DATE_KEY = 'githubBackupLastFullDate';
const PULL_OK_KEY = 'githubBackupPullOkAt';

// 单张原图 2MB、总量 8MB 上限：GitHub blob 上限 100MB，真正的瓶颈是本地
// storage.local 10MB 配额；留余量防 Git Data 载荷过大拖死 MV3 service worker。
const MAX_ASSET_BYTES = 2 * 1024 * 1024;
const MAX_ASSET_TOTAL_BYTES = 8 * 1024 * 1024;
const BLOB_CONCURRENCY = 4;
const enc = new TextEncoder();

let backupInFlight = null;
let importInFlight = null; // 导入单飞（与备份互斥，声明前移供 runFullBackup 引用）

// ===== storage 读写（全部独立键，与七牛 settings 完全隔离）=====

export async function getGithubBackupConfig() {
  const r = await chrome.storage.local.get(CONFIG_KEY);
  const c = r[CONFIG_KEY] || {};
  return {
    token: typeof c.token === 'string' ? c.token : '',
    owner: typeof c.owner === 'string' ? c.owner : '',
    repo: typeof c.repo === 'string' ? c.repo : '',
    branch: typeof c.branch === 'string' && c.branch ? c.branch : 'main',
    deviceId: typeof c.deviceId === 'string' ? c.deviceId : '',
    deviceName: typeof c.deviceName === 'string' ? c.deviceName : '',
  };
}

function newDeviceId() {
  if (globalThis.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // 老浏览器兜底：随机 128bit，设备 ID 只是可追溯标签，不参与合并
  const bytes = new Uint8Array(16);
  if (globalThis.crypto && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function saveGithubBackupConfig(patch = {}) {
  const old = await getGithubBackupConfig();
  const next = { ...old, ...patch };
  if (!next.deviceId) next.deviceId = newDeviceId();
  await chrome.storage.local.set({ [CONFIG_KEY]: next });
  return next;
}

export async function getGithubBackupStatus() {
  const r = await chrome.storage.local.get([STATUS_KEY, DATE_KEY]);
  return { status: r[STATUS_KEY] || null, lastDate: r[DATE_KEY] || '' };
}

// 成功拉取七牛后落戳，供页面与 SW 共读（跨上下文的「数据视图完整」信号）。
// 历史事故：pulledOk 曾只是 main.js 启动 IIFE 的局部变量，SW 完全看不到，
// 导致后台路径可能在未拉取的浏览器上写云。这里补一个持久化信号。
// 闸门必须绑目标空间 + 新鲜度（走查第 12 条）：旧版只记时间戳、永不过期，
// 换七牛空间后旧戳仍放行，陈旧设备（几周没开、本地旧子集）开窗全量备份会
// 把灾难恢复仓库镜像覆写成旧子集。现存 {at, target}：target 是当前七牛
// 目标指纹的哈希（cloudTargetKey 原文含 SK，只存哈希不落明文副本），
// 超过 72 小时未重新拉取也作废——开窗启动拉取会刷新，日常使用不受影响。
const PULL_OK_MAX_AGE_MS = 72 * 3600 * 1000;
function targetFingerprint(settings) {
  const raw = cloudTargetKey(settings || {});
  let h1 = 5381; let h2 = 0x811c9dc5;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    h1 = ((h1 << 5) + h1 + c) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x01000193) >>> 0;
  }
  return h1.toString(16) + '-' + h2.toString(16) + '-' + raw.length;
}
export async function markGithubPullOk() {
  let target = '';
  try { target = targetFingerprint(await getSettings()); } catch (_) { /* 读不到配置则落空指纹，闸门侧按未拉取处理 */ }
  await chrome.storage.local.set({ [PULL_OK_KEY]: { at: Date.now(), target } });
}

async function writeStatus(status) {
  try {
    await chrome.storage.local.set({ [STATUS_KEY]: status });
  } catch (e) {
    // 留痕本身是保险，绝不反过来阻断备份主流程（与 autoSnapshotStatus 同口径）
    console.warn('[browser-note] GitHub 备份状态写入失败：' + ((e && e.message) || e));
  }
}

// ===== GitHub API 最小封装 =====

// 分支名含斜杠（如 feature/x）时 ref 路径须分段编码、保留斜杠本身：
// encodeURIComponent 整串会把 / 编成 %2F，GitHub ref 路径不认。
function encodeBranch(branch) {
  return String(branch || 'main').split('/').map(encodeURIComponent).join('/');
}

function apiError(message, kind, status = 0) {
  const e = new Error(message);
  e.kind = kind || '';
  e.status = status;
  return e;
}

// 导出供 lib/messages.js 复用（v0.6.0 消息箱只读拉取）：消息箱要走同一套
// GitHub API 封装（同一套超时、鉴权头与错误分类），复制一份必然出现行为漂移。
// 只加 export 关键字，不改任何逻辑——备份链路的回归面为零。
// 注意：消息箱实际只调用本函数的 GET 语义，其自身另有带重试 / 限流识别的只读封装。
export async function ghFetch(path, cfg, options = {}) {
  const method = options.method || 'GET';
  const body = options.body == null ? null : JSON.stringify(options.body);
  let res;
  try {
    res = await fetchWithTimeout(API_ROOT + path, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + cfg.token,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
      ...(body ? { body } : {}),
    }, 30000);
  } catch (e) {
    // AbortError / 断网统一归为网络失败，状态页给明确分类
    throw apiError('网络失败：' + ((e && e.message) || e), 'network', 0);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    // 403 不全是令牌问题：GitHub 主/次级限流也返回 403（或 429）。
    // 看 x-ratelimit-remaining=0 / retry-after / 正文 rate limit 识别限流，
    // 单独归类，避免误导用户去重新生成 PAT（限流等一会儿就好）。
    const remaining = res.headers && res.headers.get
      ? res.headers.get('x-ratelimit-remaining') : null;
    const retryAfter = res.headers && res.headers.get
      ? res.headers.get('retry-after') : null;
    const rateLimited = res.status === 429
      || (res.status === 403 && (String(remaining) === '0' || retryAfter
        || /rate limit/i.test(String(text))));
    const kind = rateLimited ? 'ratelimit'
      : res.status === 401 || res.status === 403 ? 'auth'
        : res.status === 404 ? 'notfound'
          : res.status === 409 || res.status === 422 ? 'conflict' : 'api';
    const msg = rateLimited
      ? 'GitHub API 限流（' + res.status + '）'
        + (retryAfter ? '，请约 ' + retryAfter + ' 秒后重试' : '，请稍后重试')
        + '，令牌本身无问题，无需重新生成'
      : 'GitHub API ' + res.status + ' ' + String(text).slice(0, 200);
    throw apiError(msg, kind, res.status);
  }
  if (res.status === 204) return null;
  // 200 非 JSON（代理拦截页/网关错误页）必须明确报错：旧版归 null，调用方
  // 误报「仓库不存在/读取 HEAD 失败」，排查方向被带偏。先 text 后 parse，
  // 错误信息带正文片段便于定位
  const text = await res.text().catch(() => '');
  try {
    return JSON.parse(text);
  } catch (_) {
    throw apiError('GitHub API 响应不是合法 JSON（HTTP ' + res.status + '）：'
      + String(text).slice(0, 200), 'api', res.status);
  }
}

// 配置保存前的独立校验：必须存在、必须私有。
// 非私有直接拒绝保存——明文笔记推进公开仓库是不可逆的外泄，不能只"警告一下"。
// 401/403 明确提示重新配置 fine-grained PAT（只勾该仓库 Contents 读写）。
export async function validateRepo(token, owner, repo) {
  const cfg = { token, owner, repo };
  const data = await ghFetch(
    '/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo), cfg,
  );
  if (!data || typeof data !== 'object' || !data.full_name) {
    throw apiError('仓库不存在或令牌无权访问', 'notfound', 404);
  }
  if (data.private !== true) {
    throw apiError('仓库不是私有仓库，拒绝保存（明文笔记不可推到公开仓库）', 'private', 0);
  }
  return {
    private: true,
    fullName: data.full_name,
    defaultBranch: typeof data.default_branch === 'string' && data.default_branch
      ? data.default_branch : 'main',
  };
}

// ===== Git 对象哈希（零依赖 SHA-1，WebCrypto 不支持 digest('SHA-1')）=====
// 本地算 blob SHA 只为「免上传未变文件」的快速路径；真正写进 tree 的 sha
// 一律取 GitHub POST /git/blobs 的返回值，避免自己算错导致 422。

function sha1Hex(bytes) {
  const bitLen = bytes.length * 8;
  const total = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(total - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(total - 4, bitLen >>> 0, false);

  let h0 = 0x67452301, h1 = 0xEFCDAB89, h2 = 0x98BADCFE, h3 = 0x10325476, h4 = 0xC3D2E1F0;
  const w = new Int32Array(80);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getInt32(off + i * 4, false);
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (x << 1) | (x >>> 31);
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let i = 0; i < 80; i++) {
      let f = 0, k = 0;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5A827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
      else { f = b ^ c ^ d; k = 0xCA62C1D6; }
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0;
      e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = temp;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
  }
  const out = new Uint8Array(20);
  const odv = new DataView(out.buffer);
  odv.setInt32(0, h0, false); odv.setInt32(4, h1, false); odv.setInt32(8, h2, false);
  odv.setInt32(12, h3, false); odv.setInt32(16, h4, false);
  return Array.from(out).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function gitBlobSha(content) {
  const bytes = enc.encode(content);
  const header = enc.encode('blob ' + bytes.length + '\0');
  const all = new Uint8Array(header.length + bytes.length);
  all.set(header, 0);
  all.set(bytes, header.length);
  return sha1Hex(all);
}

// 稳定序列化：对象键排序，跨设备 / 跨写入顺序得到同一份内容，
// 否则 tree 比对会把"键顺序不同"误判成内容变更，两台设备同日互刷空提交。
function stableJson(value) {
  if (value === undefined || value === null) return 'null';
  if (Array.isArray(value)) {
    return '[' + value.map((v) => (v === undefined ? 'null' : stableJson(v))).join(',') + ']';
  }
  if (typeof value !== 'object') return JSON.stringify(value);
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableJson(value[k])).join(',') + '}';
}

async function contentHash(files) {
  const parts = files.map((f) => f.path + ':' + f.sha).sort().join('\n');
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(parts));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ===== 全量内容组装 =====

// meta.json 不参与 tree 比对：设备名/备份时刻天然不同，纳入比对会让两台设备
// 同日互刷空提交。meta 里只写「内容版本时间」（最新 note 的 updatedAt），
// 墙上时钟时间放进提交信息。
function utcDateKey(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

// ===== HTML → Markdown（v0.5.23 格式变更：笔记文件从 .json 改为 .md）=====
// 编辑器 getContent() 返回 innerHTML（lib/editor.js:187-189），备份仓库要的是人
// 可读的 Markdown。转换器零依赖、纯字符串处理（SW 里没有 DOMParser），且必须
// 确定性——Git tree 去重靠内容 SHA，同一段 HTML 必须永远得到同一段 MD。
// 覆盖：h1-h6 / 粗斜体 / 行内 code / fenced 代码块 / 链接 / 图片 /
// ul/ol / blockquote / hr / 段落与 br 换行 / 特殊字符转义 / 实体解码。
// 与导入侧 markdownToHtml（MD→HTML）方向相反，但覆盖同一套语法子集。

function decodeEntities(text) {
  return String(text == null ? '' : text)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (m, code) => {
      const hex = code[0].toLowerCase() === 'x';
      const cp = parseInt(hex ? code.slice(1) : code, hex ? 16 : 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    })
    .replace(/&amp;/gi, '&'); // amp 放最后，避免 &amp;lt; 被二次解码成标签
}

function stripTags(text) {
  return String(text == null ? '' : text).replace(/<[^>]*>/g, '');
}

// 只转义行内特殊字符，不碰行首 #/-/> ——块级标记由 hold() 占位保护，
// 若在这里转义行首会把我们刚生成的标题/列表/引用变成 \#、\-、\>。
function escapeMdChars(text) {
  return String(text == null ? '' : text)
    .replace(/\\/g, '\\\\')
    .replace(/([`*_[\]|])/g, '\\$1');
}

// Markdown 链接目标里的空格/括号会截断链接（[x](https://a.com/(b))），编码后保留原义
function encodeMdUrl(url) {
  return String(url || '').replace(/ /g, '%20').replace(/\(/g, '%28')
    .replace(/\)/g, '%29').replace(/</g, '%3C').replace(/>/g, '%3E');
}

function attrOf(attrs, name) {
  const m = new RegExp('\\b' + name + '\\s*=\\s*(["\'])([\\s\\S]*?)\\1', 'i').exec(attrs || '');
  return m ? m[2] : '';
}

// 行内 HTML → MD。hold() 把已生成的 Markdown 用控制字符占位，
// 避免后续 escapeMdChars 把 **、`、[] 再转义一遍。
function inlineToMd(text, hold) {
  let t = String(text == null ? '' : text);
  // 行内代码先占位：里面的 * _ [ ] 不能当 Markdown 解释
  t = t.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner) =>
    hold('`' + decodeEntities(stripTags(inner)).replace(/`/g, '\\`') + '`'));
  // 图片：正文里的缩略图 data URL 一律不内嵌，改写为指向仓库原图 assets/<id>。
  // 历史原因：内嵌缩略图让 MD 文件巨大且每次粘贴微变都触发提交，破坏 tree 去重。
  t = t.replace(/<img\b([^>]*)>/gi, (_m, attrs) => {
    const orig = attrOf(attrs, 'data-orig-id');
    const src = attrOf(attrs, 'src');
    const alt = escapeMdChars(decodeEntities(attrOf(attrs, 'alt')));
    const target = orig ? 'assets/' + orig : src;
    return hold('![' + alt + '](' + encodeMdUrl(target) + ')');
  });
  // 链接：只保留安全协议或相对路径，避免把 javascript: 写进备份仓库
  t = t.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_m, attrs, inner) => {
    const href = attrOf(attrs, 'href');
    const label = escapeMdChars(decodeEntities(stripTags(inner)));
    const safe = /^(https?:\/\/|mailto:|#|\/|\.\/|\.\.\/)/i.test(href) ? href : '';
    return hold('[' + label + '](' + encodeMdUrl(safe) + ')');
  });
  t = t.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _tag, inner) =>
    hold('**' + escapeMdChars(decodeEntities(stripTags(inner))) + '**'));
  t = t.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _tag, inner) =>
    hold('*' + escapeMdChars(decodeEntities(stripTags(inner))) + '*'));
  // 剩余标签（span.j-* 高亮、u、s 等）只去壳，内容保留
  t = t.replace(/<\/?[A-Za-z][^>]*>/g, '');
  return escapeMdChars(decodeEntities(t));
}

// 从 openIdx 处的开标签起做平衡扫描，返回对应闭标签结束位置（找不到返回 -1）。
// tags 为参与计数的标签名集合（嵌套同类标签深度 +1）。
function balancedEnd(s, openIdx, tags) {
  const re = new RegExp('<(/?)(' + tags.join('|') + ')\\b[^>]*>', 'gi');
  re.lastIndex = openIdx;
  let depth = 0;
  let m;
  while ((m = re.exec(s)) !== null) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return re.lastIndex;
  }
  return -1;
}

// 列表 HTML → Markdown（递归保留嵌套层级，旧版非贪婪正则把嵌套列表压平粘连）
function listToMd(listHtml, hold, depth) {
  const ordered = /^<ol\b/i.test(listHtml);
  const inner = listHtml.replace(/^<(?:ul|ol)\b[^>]*>/i, '').replace(/<\/(?:ul|ol)>\s*$/i, '');
  const lines = [];
  let i = 0;
  let n = 0;
  while (i < inner.length) {
    const liOpen = /<li\b[^>]*>/i.exec(inner.slice(i));
    if (!liOpen) break;
    const start = i + liOpen.index;
    const end = balancedEnd(inner, start, ['li']);
    const liHtml = end > 0 ? inner.slice(start, end) : inner.slice(start);
    i = end > 0 ? end : inner.length;
    n++;
    let body = liHtml.replace(/^<li\b[^>]*>/i, '').replace(/<\/li>\s*$/i, '');
    // 先抠出嵌套列表递归转换，其余部分做行内转换
    const nested = [];
    for (;;) {
      const sub = /<(?:ul|ol)\b[^>]*>/i.exec(body);
      if (!sub) break;
      const subEnd = balancedEnd(body, sub.index, ['ul', 'ol']);
      if (subEnd < 0) break;
      nested.push(listToMd(body.slice(sub.index, subEnd), hold, depth + 1));
      body = body.slice(0, sub.index) + body.slice(subEnd);
    }
    const marker = ordered ? n + '. ' : '- ';
    lines.push('  '.repeat(depth) + marker + inlineToMd(body, hold).trim());
    for (const sub of nested) if (sub) lines.push(sub);
  }
  return lines.join('\n');
}

// 表格 HTML → Markdown 表格（旧版单元格直接拼成一串）；首行作表头
function tableToMd(tableHtml, hold) {
  const rows = [];
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = trRe.exec(tableHtml)) !== null) {
    const cells = [];
    const cellRe = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
    let c;
    while ((c = cellRe.exec(m[1])) !== null) {
      cells.push(inlineToMd(c[1], hold).trim().replace(/\n+/g, ' '));
    }
    if (cells.length) rows.push(cells);
  }
  if (!rows.length) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r) => '| ' + Array.from({ length: width }, (_, k) => r[k] || '').join(' | ') + ' |';
  return [pad(rows[0]), '| ' + Array(width).fill('---').join(' | ') + ' |',
    ...rows.slice(1).map(pad)].join('\n');
}

// 把顶层 <tag>…</tag> 块逐个抠出转换并 hold 占位（平衡扫描，嵌套不截断）
function convertBlocks(s, tag, hold, convert) {
  let out = '';
  let rest = s;
  for (;;) {
    const open = new RegExp('<' + tag + '\\b[^>]*>', 'i').exec(rest);
    if (!open) return out + rest;
    const end = balancedEnd(rest, open.index, [tag]);
    if (end < 0) return out + rest;
    out += rest.slice(0, open.index) + '\n\n' + hold(convert(rest.slice(open.index, end))) + '\n\n';
    rest = rest.slice(end);
  }
}

export function htmlToMarkdown(html) {
  const tokens = [];
  const hold = (md) => {
    const key = '\u0001' + tokens.length + '\u0001';
    tokens.push(md);
    return key;
  };
  // br 必须最先转成真实换行：若等 <p>/<blockquote> 处理后的最后一遍才转，
  // 残留标签已被 inlineToMd 的「去壳」正则吃掉，换行就永久丢了。
  let s = String(html == null ? '' : html)
    .replace(/\r\n?/g, '\n')
    .replace(/<br\s*\/?>/gi, '\n');

  // fenced 代码块：先抠出来占位，内部内容不再参与任何 Markdown 转换。
  // 代码高亮产生的 <span class="j-*"> 只去壳，源码原样保留。
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner) => {
    const lm = /<code\b[^>]*\bclass\s*=\s*["'][^"']*language-([A-Za-z0-9_+#.-]+)[^"']*["'][^>]*>/i.exec(inner);
    const lang = lm ? lm[1] : '';
    const code = decodeEntities(stripTags(
      inner.replace(/^\s*<code\b[^>]*>/i, '').replace(/<\/code>\s*$/i, ''),
    )).replace(/\n+$/, '');
    // 代码内含 ``` 时固定三反引号围栏会提前闭合、后半段变正文；
    // 围栏长度取代码内最长反引号串 +1（至少 3）
    const longest = Math.max(0, ...(code.match(/`+/g) || []).map((r) => r.length));
    const fence = '`'.repeat(Math.max(3, longest + 1));
    return '\n\n' + hold(fence + lang + '\n' + code + '\n' + fence) + '\n\n';
  });
  // 标题 / 列表 / 引用 / 分割线：块级标记也走 hold 占位
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, n, inner) =>
    '\n\n' + hold('#'.repeat(Number(n)) + ' ' + inlineToMd(inner, hold)) + '\n\n');
  s = convertBlocks(s, 'ul', hold, (h) => listToMd(h, hold, 0));
  s = convertBlocks(s, 'ol', hold, (h) => listToMd(h, hold, 0));
  s = convertBlocks(s, 'table', hold, (h) => tableToMd(h, hold));
  s = s.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner) =>
    '\n\n' + hold(inlineToMd(inner, hold).split('\n').map((l) => '> ' + l).join('\n')) + '\n\n');
  s = s.replace(/<hr\b[^>]*\/?>/gi, () => '\n\n' + hold('---') + '\n\n');
  // 段落里的行内转换结果必须 hold 占位：否则最后一遍 inlineToMd 会再次
  // 转义同一段文本，把 \* 变成 \\\*（双重转义），破坏确定性与可读性。
  s = s.replace(/<p\b[^>]*>([\s\S]*?)<\/p>/gi, (_m, inner) =>
    '\n\n' + hold(inlineToMd(inner, hold)) + '\n\n');
  s = s.replace(/<\/?(?:div|section|article)\b[^>]*>/gi, '\n');
  s = inlineToMd(s, hold);

  // 折叠多余空行；每段之间恰好一个空行，确保重复运行输出逐字节一致
  s = s.split('\n').map((l) => l.replace(/\s+$/, '')).join('\n')
    .replace(/\n{3,}/g, '\n\n').trim();
  // 从后往前还原：内层 token 先创建，倒序替换可正确处理嵌套（粗体里含代码）
  for (let i = tokens.length - 1; i >= 0; i--) {
    s = s.split('\u0001' + i + '\u0001').join(tokens[i]);
  }
  return s;
}

async function buildFileMap(cfg) {
  const notes = await getNotes();
  const ids = Object.keys(notes).sort();
  const files = [];
  const skippedAssets = [];
  const versions = [];
  let noteCount = 0;

  for (const id of ids) {
    const n = notes[id];
    if (!n || typeof n !== 'object') continue;
    noteCount++;
    // YAML front matter 保留 JSON 时代的完整字段（id/标题/创建与更新时间/墓碑），
    // 正文才是人可读 Markdown——灾难恢复时元数据不丢。JSON.stringify 的双引号串
    // 是合法 YAML，且确定性；正文里的缩略图 data URL 由 htmlToMarkdown 改写成
    // assets/<id> 引用，原图本体走下方 assets/ 分支。
    const front = [
      '---',
      'id: ' + JSON.stringify(n.id || id),
      'title: ' + JSON.stringify(n.title || ''),
      'createdAt: ' + JSON.stringify(typeof n.createdAt === 'number' ? n.createdAt : 0),
      'updatedAt: ' + JSON.stringify(typeof n.updatedAt === 'number' ? n.updatedAt : 0),
      'deleted: ' + (!!n.deleted),
      '---',
      '',
    ].join('\n');
    files.push({
      path: 'notes/' + id + '.md',
      content: front + htmlToMarkdown(n.content || ''),
    });
    if (typeof n.updatedAt === 'number') versions.push(n.updatedAt);
  }

  const index = ids.filter((id) => notes[id] && typeof notes[id] === 'object').map((id) => ({
    id,
    title: notes[id].title || '',
    updatedAt: notes[id].updatedAt || 0,
  }));
  files.push({ path: 'index.json', content: stableJson(index) });

  // 原图键名 img:<id>；从笔记正文里的 data-orig-id 反查篇名，
  // 超限时状态区要写「哪篇笔记的图被跳过」，而不是一个无意义的 img id。
  const titleByImg = new Map();
  for (const n of Object.values(notes)) {
    // 已删笔记引用的图算孤儿：不备份、不占 8MB 额度（旧版遍历全部 img: 键，
    // 孤儿图按字典序排前面时在用原图每次都被饿死跳过）
    if (!n || typeof n !== 'object' || n.deleted) continue;
    const re = /data-orig-id="([^"]+)"/g;
    const html = n.content || '';
    let m;
    while ((m = re.exec(html)) !== null) {
      if (!titleByImg.has(m[1])) titleByImg.set(m[1], n.title || '(无标题)');
    }
  }

  const all = await chrome.storage.local.get(null);
  // 只备份被现存笔记正文 data-orig-id 引用的原图
  const imgKeys = Object.keys(all)
    .filter((k) => k.startsWith('img:') && titleByImg.has(k.slice(4))).sort();
  let assetCount = 0;
  let totalBytes = 0;
  for (const key of imgKeys) {
    const imgId = key.slice(4);
    const label = titleByImg.get(imgId) || imgId;
    const data = all[key];
    const content = typeof data === 'string' ? data : '';
    if (!content) {
      skippedAssets.push({ name: label, reason: '原图内容为空' });
      continue;
    }
    const bytes = enc.encode(content).length;
    if (bytes > MAX_ASSET_BYTES) {
      skippedAssets.push({ name: label, reason: '原图 ' + Math.round(bytes / 1024) + 'KB 超过单图 2MB 上限' });
      continue;
    }
    if (totalBytes + bytes > MAX_ASSET_TOTAL_BYTES) {
      skippedAssets.push({ name: label, reason: '原图总量超过 8MB 上限' });
      continue;
    }
    totalBytes += bytes;
    assetCount++;
    // 存的是完整 data URL（data:image/jpeg;base64,...）：恢复时原样写回 img:<id>
    files.push({ path: 'assets/' + imgId, content });
  }

  for (const f of files) f.sha = gitBlobSha(f.content);
  const hash = await contentHash(files);
  // meta 只放由内容确定性导出的字段：设备信息在提交信息里已有，skippedAssets
  // 在本地状态里有。旧版把 device/skippedAssets 写进 meta 又在 diff=0 时不提交，
  // meta 长期停留在旧设备/旧跳过名单；若改为每次提交，两台设备又会交替刷
  // meta-only 提交。内容确定性 meta 两边都避开：内容不变 meta 必不变，
  // diff=0 且 meta 相同才跳过，meta 不同（旧格式升级等）补一次提交后即稳定。
  files.push({
    path: 'meta.json',
    content: stableJson({
      contentVersionAt: versions.length ? Math.max(...versions) : 0,
      noteCount,
      assetCount,
      contentHash: hash,
    }),
  });
  files[files.length - 1].sha = gitBlobSha(files[files.length - 1].content);
  return { files, noteCount, assetCount, skippedAssets };
}

const isCompared = (path) => path !== 'meta.json'
  && (path === 'index.json' || path.startsWith('notes/') || path.startsWith('assets/'));
const isManaged = (path) => isCompared(path) || path === 'meta.json';

// ===== Git Data API 一次原子提交 =====

async function createBlobs(cfg, changed) {
  const shas = new Map();
  let cursor = 0;
  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= changed.length) return;
      const f = changed[i];
      const data = await ghFetch('/repos/' + encodeURIComponent(cfg.owner) + '/'
        + encodeURIComponent(cfg.repo) + '/git/blobs', cfg, {
        method: 'POST',
        body: { content: f.content, encoding: 'utf-8' },
      });
      if (!data || !data.sha) throw apiError('创建 blob 未返回 sha', 'api', 0);
      shas.set(f.path, data.sha);
    }
  }
  await Promise.all(Array.from({ length: Math.min(BLOB_CONCURRENCY, changed.length) }, worker));
  return shas;
}

function humanError(e) {
  if (!e) return '未知失败';
  if (e.kind === 'not-configured') return e.message;
  if (e.kind === 'not-pulled') return e.message;
  if (e.kind === 'private') return e.message;
  if (e.kind === 'ratelimit') return e.message;
  if (e.kind === 'empty-local') return e.message;
  if (e.kind === 'auth') return '令牌失效或权限不足（401/403），请重新配置 fine-grained PAT（仅该仓库 Contents 读写）';
  if (e.kind === 'network') return e.message;
  return 'GitHub 备份失败：' + ((e.message) || e);
}

async function doRunFullBackup(trigger) {
  const at = Date.now();
  const cfg = await getGithubBackupConfig();
  const base = { at, ok: false, reason: '', trigger, noteCount: 0, assetCount: 0, committed: false };

  if (trigger === 'daily') {
    const d = await chrome.storage.local.get(DATE_KEY);
    // 本机时钟曾快到未来时 DATE_KEY 会写成未来日期，时钟校正后旧逻辑
    // 「存量 >= 今天」恒真，daily 每天都被跳过直到真实日期追上。未来/非法
    // 日期戳视为无效并清除，照常备份、成功后重写正确日期
    const stored = typeof d[DATE_KEY] === 'string' ? d[DATE_KEY] : '';
    const todayKey = utcDateKey(new Date(at));
    if (stored && (!/^\d{4}-\d{2}-\d{2}$/.test(stored) || stored > todayKey)) {
      await chrome.storage.local.remove(DATE_KEY);
    } else if (stored && stored >= todayKey) {
      // 今日已成功（同日两设备也靠这里少一次 API 往返）；不改状态、不重复标戳
      return { ok: true, skipped: true, reason: '今日已备份', at };
    }
  }
  if (!cfg.token || !cfg.owner || !cfg.repo) {
    const err = apiError('未配置 GitHub 备份：请在设置页保存令牌与仓库', 'not-configured');
    await writeStatus({ ...base, reason: humanError(err) });
    return { ok: false, reason: humanError(err) };
  }
  // 拉取闸门跨上下文：pulledOk 曾只是页面局部变量，SW 看不见。这里读持久化戳；
  // 清空后（resetStampAt 更新）旧戳作废，必须重新拉取，防止给即将清空/刚清空的
  // 数据做全量镜像。
  const g = await chrome.storage.local.get([PULL_OK_KEY, 'resetStampAt']);
  const pullOk = g[PULL_OK_KEY];
  const pullAt = pullOk && typeof pullOk === 'object' ? Number(pullOk.at) || 0 : 0;
  let curTarget = '';
  try { curTarget = targetFingerprint(await getSettings()); } catch (_) { /* 读不到按不匹配处理 */ }
  // 旧版纯时间戳格式（无指纹）一律作废重拉；换空间指纹不符、超 72 小时、
  // 清空后旧戳，任一命中都拦——灾难恢复仓库宁可少备一次，不可被旧子集覆写
  if (!pullAt || !pullOk.target || pullOk.target !== curTarget
    || at - pullAt > PULL_OK_MAX_AGE_MS
    || (g.resetStampAt && pullAt < g.resetStampAt)) {
    const err = apiError('未拉取或拉取已过期/空间已更换：请先打开笔记窗口完成七牛拉取再备份', 'not-pulled');
    await writeStatus({ ...base, reason: humanError(err) });
    return { ok: false, reason: humanError(err) };
  }
  // 本地为空不写：与 backupRecent / createSnapshot 同款闸门。清空（wipe）后
  // lastPullAt 仍在，页面 pulledOk 可能为真，若不拦住会往灾难恢复仓库提交一份
  // "0 篇笔记"的空镜像——备份仓库反而成了清空现场。宁可跳过，等有数据再备。
  const localNotes = await getNotes();
  if (Object.keys(localNotes).length === 0) {
    const err = apiError('本地笔记为空，跳过全量备份（清空后请先拉取恢复数据）', 'empty-local');
    await writeStatus({ ...base, reason: err.message });
    return { ok: false, reason: err.message, at };
  }
  // 过程留痕：Git Data 流程跨大量 await，先写一条 running 状态让设置页通过
  // onChanged 实时看到进度。万一 SW 中途被回收，状态停在 running，UI 会明确
  // 提示"可能已中断"，而不是假装成功；日期不标，下次打开自动重试。
  await writeStatus({ ...base, running: true, reason: '全量备份进行中…' });

  try {
    const built = await buildFileMap(cfg);
    // 本地有 key 但全是无效条目时 noteCount=0：旧版照常提交 index.json=[] 空镜像。
    // 与本地为空同口径中止报错，绝不把灾难恢复仓库刷成空。
    if (!built.noteCount) {
      throw apiError('本地笔记全部无效（无可备份条目），中止全量备份', 'empty-local');
    }
    base.noteCount = built.noteCount;
    base.assetCount = built.assetCount;
    base.skippedAssetCount = built.skippedAssets.length;
    base.skippedAssets = built.skippedAssets.slice(0, 20);
    const repoPath = '/repos/' + encodeURIComponent(cfg.owner) + '/' + encodeURIComponent(cfg.repo);

    // ref 更新被拒（另一设备刚提交）→ 基于最新 HEAD 重组重试一次。
    for (let attempt = 0; attempt < 2; attempt++) {
      const ref = await ghFetch(repoPath + '/git/ref/heads/' + encodeBranch(cfg.branch), cfg);
      if (!ref || !ref.object || !ref.object.sha) throw apiError('读取仓库 HEAD 失败', 'api', 0);
      const headSha = ref.object.sha;
      const commitInfo = await ghFetch(repoPath + '/git/commits/' + headSha, cfg);
      if (!commitInfo || !commitInfo.tree || !commitInfo.tree.sha) throw apiError('读取 HEAD tree 失败', 'api', 0);
      const treeSha = commitInfo.tree.sha;
      const treeData = await ghFetch(repoPath + '/git/trees/' + treeSha + '?recursive=1', cfg);
      // tree 超 GitHub 上限（约 10 万条目/7MB）响应带 truncated:true，remote
      // map 不完整会让 diff 恒 >0、每次开/关窗空转提交。截断就中止报错，
      // 不拿残缺比对结果做提交决策。
      if (treeData && treeData.truncated) {
        throw apiError('仓库文件过多，GitHub tree 响应被截断，中止备份以免空转提交', 'api', 0);
      }
      const entries = (treeData && Array.isArray(treeData.tree)) ? treeData.tree : [];
      const remote = new Map();
      for (const e of entries) {
        if (e && e.type === 'blob' && typeof e.path === 'string' && isManaged(e.path)) {
          remote.set(e.path, e.sha);
        }
      }

      const ours = new Map();
      for (const f of built.files) if (isCompared(f.path)) ours.set(f.path, f.sha);
      const remoteCmp = new Map();
      for (const [p, sha] of remote) if (isCompared(p)) remoteCmp.set(p, sha);

      // 只比对「本地当前要写的文件」：仓库里多出来的历史文件不参与比对，
      // 也不发 sha:null 删除。评审硬约束 1：本期无删除入口，不做删除同步，
      // 不做 GitHub 物理删——灾难恢复仓库留住旧文件比删掉更安全。
      // 若不排除远端独有路径，每次全量都会把它们算成差异，产生无穷空提交。
      let diff = 0;
      for (const [p, sha] of ours) if (remoteCmp.get(p) !== sha) diff++;
      // 内容零差异但 meta 不同（旧格式 meta 含 device 等）也要补一次提交更新
      // meta；meta 已是内容确定性字段，补完即稳定，不会两设备交替刷提交。
      const metaFile = built.files.find((f) => f.path === 'meta.json');
      const metaDiff = metaFile && remote.get('meta.json') !== metaFile.sha;
      if (diff === 0 && !metaDiff) {
        // 零差异：不产生提交，只更新本地日期记录（成功才标）
        const status = {
          ...base, ok: true, reason: built.skippedAssets.length
            ? '内容无差异，未产生提交；' + built.skippedAssets.length + ' 张原图已跳过（见详情）'
            : '内容无差异，未产生提交',
        };
        await writeStatus(status);
        await chrome.storage.local.set({ [DATE_KEY]: utcDateKey(new Date(at)) });
        return { ok: true, skipped: true, committed: false, reason: status.reason, at, noteCount: built.noteCount };
      }

      // 未变文件靠 base_tree 保留；变更文件重新 POST blob 取 GitHub 侧 sha。
      // base_tree 会原样保留远端多出来的历史文件：没有删除入口就不做物理删，
      // 它们只是不再被 index.json 引用，恢复时以 index.json 为准。
      const changed = built.files.filter((f) => remote.get(f.path) !== f.sha);
      const blobShas = await createBlobs(cfg, changed);
      const treeEntries = [];
      for (const f of built.files) {
        if (remote.get(f.path) === f.sha) continue;
        const sha = blobShas.get(f.path);
        if (!sha) throw apiError('blob 缺失：' + f.path, 'api', 0);
        treeEntries.push({ path: f.path, mode: '100644', type: 'blob', sha });
      }

      const msgDevice = cfg.deviceName || (cfg.deviceId ? cfg.deviceId.slice(0, 8) : '未知设备');
      const message = 'backup: ' + new Date(at).toISOString()
        + ' · 笔记 ' + built.noteCount + ' 篇 · 设备 ' + msgDevice;
      const newTree = await ghFetch(repoPath + '/git/trees', cfg, {
        method: 'POST', body: { base_tree: treeSha, tree: treeEntries },
      });
      if (!newTree || !newTree.sha) throw apiError('创建 tree 失败', 'api', 0);
      const newCommit = await ghFetch(repoPath + '/git/commits', cfg, {
        method: 'POST', body: { message, tree: newTree.sha, parents: [headSha] },
      });
      if (!newCommit || !newCommit.sha) throw apiError('创建 commit 失败', 'api', 0);
      try {
        await ghFetch(repoPath + '/git/refs/heads/' + encodeBranch(cfg.branch), cfg, {
          method: 'PATCH', body: { sha: newCommit.sha, force: false },
        });
      } catch (e) {
        if ((e.status === 409 || e.status === 422) && attempt === 0) continue; // 基于新 HEAD 重组重试一次
        throw e;
      }

      const warnings = built.skippedAssets.length
        ? '；跳过 ' + built.skippedAssets.length + ' 张原图：'
          + built.skippedAssets.slice(0, 5).map((s) => s.name + '（' + s.reason + '）').join('、')
        : '';
      const status = {
        ...base, ok: true, committed: true,
        reason: '全量备份成功，提交 ' + newCommit.sha.slice(0, 7) + warnings,
        commitSha: newCommit.sha,
      };
      await writeStatus(status);
      await chrome.storage.local.set({ [DATE_KEY]: utcDateKey(new Date(at)) });
      return { ok: true, skipped: false, committed: true, reason: status.reason, at, noteCount: built.noteCount, commitSha: newCommit.sha };
    }
    throw apiError('仓库引用更新冲突，重试一次后仍失败', 'conflict', 409);
  } catch (e) {
    const reason = humanError(e);
    await writeStatus({ ...base, reason });
    return { ok: false, reason, at };
  }
}

// 单飞守卫：同类触发共享一次执行，不给仓库造竞争提交。
// 但 daily 的「今日已备份」跳过语义不能污染手动/开窗/关窗触发：daily 在跑时
// 到达的非 daily 触发排队等它结束后再真跑一次，而不是拿到同一份 skipped 结果
// （旧版手动点「立即全量备份」可能看似无反应、实际没备份）。
export function runFullBackup({ trigger = 'manual' } = {}) {
  if (backupInFlight
    && (backupInFlight.trigger !== 'daily' || trigger === 'daily')) {
    return backupInFlight.promise;
  }
  // 与导入互斥：导入进行中触发的备份排队等导入完成后再跑（镜像导入后
  // 一致状态），不与导入并发读中间态；导入侧则在备份进行中直接拒绝
  const prevParts = [];
  if (backupInFlight) prevParts.push(backupInFlight.promise.catch(() => {}));
  if (importInFlight) prevParts.push(importInFlight.catch(() => {}));
  const prev = prevParts.length ? Promise.all(prevParts) : Promise.resolve();
  const entry = { trigger, promise: null };
  entry.promise = prev.then(() => doRunFullBackup(trigger))
    .finally(() => { if (backupInFlight === entry) backupInFlight = null; });
  backupInFlight = entry;
  return entry.promise;
}

// 页面 → SW：页面侧只负责触发与展示，真正的 Git Data 流程放 SW。
// 用 Promise 包装并整体兜底，避免扩展重载后的 "Extension context invalidated"
// 同步抛异常变成 Uncaught Error（与 main.js flushSyncSafe 同款防线）。
export async function requestFullBackup(trigger = 'manual') {
  try {
    if (!chrome.runtime || !chrome.runtime.id) return { ok: false, reason: '扩展上下文已失效，请重开窗口' };
    const res = await chrome.runtime.sendMessage({ type: 'github-full-backup', trigger });
    return res || { ok: false, reason: '后台无响应' };
  } catch (e) {
    return { ok: false, reason: '后台无响应：' + ((e && e.message) || e) };
  }
}

// ===== 从 GitHub 备份导入恢复（灾难恢复入口）=====
// 与全量备份同仓库同配置：读 index.json 列笔记，逐篇取 notes/<id>.md
// （兼容更早的 notes/<id>.json），assets/<imgId> 原图写回 img:<imgId>。
//
// 安全口径（与备份侧同级谨慎，导入是写本地数据的操作）：
//  1) 先校验仓库为私有（validateRepo），公开仓库拒绝——防配置被改后
//     从他人仓库灌数据；tree 截断直接中止，不拿残缺清单做合并决策。
//  2) 全部文件先下载+解析完才动本地：任一步失败本地原样不动。
//  3) 合并而非覆盖：本地没有的篇目新增；同 id 只在备份 updatedAt
//     严格更新时才替换；本地更新或同刻一律保留本地。备份里的墓碑
//     （deleted）只在更新时才落到本地，本地没有的墓碑不新增。
//  4) 写入前先做安全快照：优先七牛手动快照（createSnapshot，可从
//     设置页回退列表恢复）；七牛未配置/快照跳过时把当前 notes 存
//     本地键 githubImportSafetyBackup 兜底。本地为空则无需快照。
//     两条都失败则中止导入，绝不无保护覆盖。
//  5) 原图先写、笔记后写：笔记写入失败时最多留孤儿 img: 键（无害），
//     不会出现笔记引用了不存在原图的半成品状态被当成成功。
//
// 局限（Markdown 是有损格式，备份时已决定）：正文经 htmlToMarkdown
// 转换后，行内字体样式、图片缩略图尺寸、代码高亮 span、消息箱
// <!-- msg:id --> 注释标记等 HTML 细节在备份文件里已不存在，导入
// 只能按 Markdown 语义重建近似 HTML（标题/粗斜体/代码块/列表/引用/
// 表格/链接/图片）。front matter 里的 id/标题/时间/墓碑是无损的。
// 因此导入定位是灾难恢复，不是日常同步通道（日常同步走七牛）。

const IMPORT_SAFETY_KEY = 'githubImportSafetyBackup';

function decodeBlobText(data) {
  if (!data || typeof data.content !== 'string') {
    throw apiError('读取备份文件失败：响应无内容', 'api', 0);
  }
  if (data.encoding !== 'base64') return data.content;
  const bin = atob(data.content.replace(/\s+/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function fetchBlobText(cfg, repoPath, sha) {
  const data = await ghFetch(repoPath + '/git/blobs/' + encodeURIComponent(sha), cfg);
  return decodeBlobText(data);
}

// 并发限流 map：与 createBlobs 同口径，避免几百篇笔记同时打 API 触发次级限流
async function mapLimited(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function escapeHtmlText(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Markdown 行内 → HTML：先整体转义，再处理图片/链接/粗斜体/行内代码，
// 顺序上代码最先占位，避免代码里的 ** 被当粗体。只认 http(s)/data:image
// 链接目标，其余降级为纯文本——备份仓库内容同样按不可信输入处理，
// 导入结果还会再过编辑器 sanitizeContent，这里先挡一层。
function mdInlineToHtml(text, assetDataById) {
  const held = [];
  const hold = (html) => {
    const key = '\u0001' + held.length + '\u0001';
    held.push(html);
    return key;
  };
  let s = escapeHtmlText(text);
  s = s.replace(/`([^`]+)`/g, (_m, code) => hold('<code>' + code + '</code>'));
  s = s.replace(/!\[([^\]]*)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g, (_m, alt, url) => {
    const am = /^assets\/([A-Za-z0-9_-]+)$/.exec(url);
    if (am && assetDataById && assetDataById.has(am[1])) {
      return hold('<img src="' + escapeHtmlText(assetDataById.get(am[1]))
        + '" data-orig-id="' + am[1] + '" alt="">');
    }
    if (/^data:image\//i.test(url)) return hold('<img src="' + url + '" alt="">');
    return alt; // 远程图片不导入（sanitize 默认也会剥），保留 alt 文字
  });
  s = s.replace(/\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g, (_m, label, url) => {
    const clean = url.replace(/%28/g, '(').replace(/%29/g, ')');
    if (!/^https?:\/\//i.test(clean)) return label;
    return hold('<a href="' + escapeHtmlText(clean) + '">' + label + '</a>');
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>');
  // 反转义 htmlToMarkdown 的转义字符（\* \# 等），放在结构处理之后
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!|>])/g, '$1');
  for (let i = held.length - 1; i >= 0; i--) {
    s = s.split('\u0001' + i + '\u0001').join(held[i]);
  }
  return s;
}

// Markdown 正文 → 笔记 HTML（htmlToMarkdown 的近似逆转换，覆盖同一语法子集）。
// 导出供测试与设置页预览复用。
export function markdownToHtml(md, assetDataById = null) {
  const lines = String(md == null ? '' : md).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  const isBlockStart = (l) => /^#{1,6}\s/.test(l) || /^```/.test(l) || /^>\s?/.test(l)
    || /^\s*[-*+]\s+/.test(l) || /^\s*\d+[.)]\s+/.test(l) || /^(-{3,}|\*{3,})$/.test(l.trim())
    || /^\|.*\|\s*$/.test(l);
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const fence = /^(`{3,})([A-Za-z0-9_+#.-]*)\s*$/.exec(line);
    if (fence) {
      const close = new RegExp('^`{' + fence[1].length + ',}\\s*$');
      const buf = [];
      i++;
      while (i < lines.length && !close.test(lines[i])) buf.push(lines[i++]);
      i++; // 跳过闭合围栏（文件截断时 i 越界也安全）
      const cls = fence[2] ? ' class="language-' + escapeHtmlText(fence[2]) + '"' : '';
      out.push('<pre><code' + cls + '>' + escapeHtmlText(buf.join('\n')) + '</code></pre>');
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      out.push('<h' + h[1].length + '>' + mdInlineToHtml(h[2], assetDataById) + '</h' + h[1].length + '>');
      i++;
      continue;
    }
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) { out.push('<hr>'); i++; continue; }
    if (/^>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ''));
      out.push('<blockquote>' + buf.map((l) => mdInlineToHtml(l, assetDataById)).join('<br>') + '</blockquote>');
      continue;
    }
    if (/^\|.*\|\s*$/.test(line) && i + 1 < lines.length
      && /^\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|')
        .map((c) => c.trim().replace(/\\\|/g, '|'));
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && /^\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]));
      out.push('<table><thead><tr>'
        + head.map((c) => '<th>' + mdInlineToHtml(c, assetDataById) + '</th>').join('')
        + '</tr></thead><tbody>'
        + rows.map((r) => '<tr>' + r.map((c) => '<td>' + mdInlineToHtml(c, assetDataById) + '</td>').join('') + '</tr>').join('')
        + '</tbody></table>');
      continue;
    }
    const listItem = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (listItem) {
      // 扁平收集连续列表行，按缩进（每 2 空格一层）重建嵌套；有序/无序
      // 以首行类型为准，混合嵌套的精确类型在 Markdown 里本就难无损还原
      const items = [];
      while (i < lines.length) {
        const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
        if (!m) break;
        items.push({ depth: Math.floor(m[1].length / 2), ordered: /\d/.test(m[2]), text: m[3] });
        i++;
      }
      const build = (start, depth) => {
        const tag = items[start].ordered ? 'ol' : 'ul';
        let html = '<' + tag + '>';
        let j = start;
        while (j < items.length && items[j].depth >= depth) {
          if (items[j].depth > depth) {
            const [sub, next] = build(j, items[j].depth);
            html = html.replace(/<\/li>$/, sub + '</li>');
            j = next;
          } else {
            html += '<li>' + mdInlineToHtml(items[j].text, assetDataById) + '</li>';
            j++;
          }
        }
        return [html + '</' + tag + '>', j];
      };
      out.push(build(0, items[0].depth)[0]);
      continue;
    }
    const buf = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) buf.push(lines[i++]);
    out.push('<p>' + buf.map((l) => mdInlineToHtml(l, assetDataById)).join('<br>') + '</p>');
  }
  return out.join('');
}

// 解析 notes/<id>.md：front matter（buildFileMap 写的 JSON 值 YAML）+ 正文。
// 无 front matter 时退化为：标题取首个 # 标题，正文整篇转换，时间取 index 值。
function parseBackupMarkdown(text, fallback) {
  const src = String(text == null ? '' : text);
  const meta = {};
  let body = src;
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(src);
  if (fm) {
    body = src.slice(fm[0].length);
    for (const line of fm[1].split('\n')) {
      const m = /^([A-Za-z]+):\s*(.*)$/.exec(line);
      if (!m) continue;
      try { meta[m[1]] = JSON.parse(m[2]); } catch (_) { meta[m[1]] = m[2].trim(); }
    }
  }
  let title = typeof meta.title === 'string' ? meta.title : (fallback.title || '');
  if (!title) {
    const hm = /^#\s+(.+)$/m.exec(body);
    if (hm) title = hm[1].trim();
  }
  return {
    id: typeof meta.id === 'string' && meta.id ? meta.id : fallback.id,
    title,
    createdAt: typeof meta.createdAt === 'number' ? meta.createdAt : 0,
    updatedAt: typeof meta.updatedAt === 'number' ? meta.updatedAt : (fallback.updatedAt || 0),
    deleted: meta.deleted === true,
    bodyMd: body,
  };
}

async function doImportFromGithubBackup(cfgIn) {
  const saved = await getGithubBackupConfig();
  const cfg = { ...saved, ...(cfgIn || {}) };
  if (!cfg.branch) cfg.branch = 'main';
  if (!cfg.token || !cfg.owner || !cfg.repo) {
    return { ok: false, reason: '未配置 GitHub 备份：请先在设置页保存令牌与仓库' };
  }
  if (backupInFlight) {
    return { ok: false, reason: '全量备份进行中，请等它结束后再导入' };
  }
  try {
    // 私有校验与保存配置时同口径：公开仓库拒绝导入
    await validateRepo(cfg.token, cfg.owner, cfg.repo);
    const repoPath = '/repos/' + encodeURIComponent(cfg.owner) + '/' + encodeURIComponent(cfg.repo);
    const ref = await ghFetch(repoPath + '/git/ref/heads/' + encodeBranch(cfg.branch), cfg);
    if (!ref || !ref.object || !ref.object.sha) throw apiError('读取仓库 HEAD 失败', 'api', 0);
    const commitInfo = await ghFetch(repoPath + '/git/commits/' + ref.object.sha, cfg);
    if (!commitInfo || !commitInfo.tree || !commitInfo.tree.sha) {
      throw apiError('读取 HEAD tree 失败', 'api', 0);
    }
    const treeData = await ghFetch(
      repoPath + '/git/trees/' + commitInfo.tree.sha + '?recursive=1', cfg);
    if (treeData && treeData.truncated) {
      throw apiError('仓库文件过多，GitHub tree 响应被截断，中止导入', 'api', 0);
    }
    const blobs = new Map();
    const blobSizes = new Map(); // path -> 字节数（原图配额预检用）
    for (const e of (treeData && Array.isArray(treeData.tree)) ? treeData.tree : []) {
      if (e && e.type === 'blob' && typeof e.path === 'string') {
        blobs.set(e.path, e.sha);
        if (typeof e.size === 'number') blobSizes.set(e.path, e.size);
      }
    }

    // 以 index.json 为准列笔记（备份侧口径：远端多出的历史文件不引用）；
    // index 缺失/损坏时退化为扫描 notes/ 目录，尽量恢复
    let index = [];
    if (blobs.has('index.json')) {
      try {
        const parsed = JSON.parse(await fetchBlobText(cfg, repoPath, blobs.get('index.json')));
        if (Array.isArray(parsed)) index = parsed;
      } catch (_) { index = []; }
    }
    const wanted = new Map(); // id -> {id,title,updatedAt,path}
    for (const e of index) {
      if (!e || typeof e.id !== 'string' || !e.id) continue;
      const path = blobs.has('notes/' + e.id + '.md') ? 'notes/' + e.id + '.md'
        : blobs.has('notes/' + e.id + '.json') ? 'notes/' + e.id + '.json' : '';
      if (path) wanted.set(e.id, { id: e.id, title: e.title || '', updatedAt: e.updatedAt || 0, path });
    }
    if (!wanted.size) {
      for (const path of blobs.keys()) {
        const m = /^notes\/(.+)\.(md|json)$/.exec(path);
        if (m && !wanted.has(m[1])) {
          wanted.set(m[1], { id: m[1], title: '', updatedAt: 0, path });
        }
      }
    }
    if (!wanted.size) {
      return { ok: false, reason: '备份仓库里没有可导入的笔记（index.json 与 notes/ 均为空）' };
    }

    // 全部下载+解析完才动本地；单篇失败整批中止并点名文件
    const entries = [...wanted.values()];
    const parsedNotes = await mapLimited(entries, BLOB_CONCURRENCY, async (e) => {
      let text;
      try {
        text = await fetchBlobText(cfg, repoPath, blobs.get(e.path));
      } catch (err) {
        throw apiError('下载备份文件失败：' + e.path + '（' + ((err && err.message) || err) + '）',
          err && err.kind, err && err.status);
      }
      if (e.path.endsWith('.json')) {
        let obj;
        try { obj = JSON.parse(text); } catch (_) {
          throw apiError('备份文件损坏（JSON 解析失败）：' + e.path, 'api', 0);
        }
        if (!obj || typeof obj !== 'object') {
          throw apiError('备份文件损坏（非对象）：' + e.path, 'api', 0);
        }
        return {
          id: typeof obj.id === 'string' && obj.id ? obj.id : e.id,
          title: typeof obj.title === 'string' ? obj.title : e.title,
          createdAt: typeof obj.createdAt === 'number' ? obj.createdAt : 0,
          updatedAt: typeof obj.updatedAt === 'number' ? obj.updatedAt : e.updatedAt,
          deleted: obj.deleted === true,
          contentHtml: typeof obj.content === 'string' ? obj.content : '',
          bodyMd: null,
        };
      }
      return { ...parseBackupMarkdown(text, e), contentHtml: null };
    });

    // 合并决策：本地没有→新增（墓碑除外）；备份严格更新→替换；其余保留本地
    const local = await getNotes();
    const patch = {};
    let added = 0;
    let updated = 0;
    let skipped = 0;
    const toApply = [];
    for (const n of parsedNotes) {
      const cur = local[n.id];
      if (!cur || typeof cur !== 'object') {
        if (n.deleted) { skipped++; continue; }
        toApply.push(n);
        added++;
      } else if ((n.updatedAt || 0) > (Number(cur.updatedAt) || 0)) {
        toApply.push(n);
        updated++;
      } else {
        skipped++;
      }
    }
    if (!toApply.length) {
      return {
        ok: true, added: 0, updated: 0, skipped, assets: 0,
        reason: '备份与本地无差异（本地已是最新），未做任何修改',
      };
    }

    // 只下载将被应用的笔记引用的原图；assets 内容是完整 data URL
    const assetIds = new Set();
    for (const n of toApply) {
      const src = n.bodyMd != null ? n.bodyMd : n.contentHtml;
      for (const m of String(src).matchAll(/assets\/([A-Za-z0-9_-]+)/g)) assetIds.add(m[1]);
      for (const m of String(src).matchAll(/data-orig-id="([A-Za-z0-9_-]+)"/g)) assetIds.add(m[1]);
    }
    const assetDataById = new Map();
    const assetList = [...assetIds].filter((id) => blobs.has('assets/' + id));
    // 原图总量配额预检（下载前按 tree size 估算）：storage.local 上限 10MB，
    // 整批 img: 写超限会整批失败且原因不明。超 8MB（与备份侧总量上限同口径）
    // 或预计超本地配额就提前中止，本地未动、原因明确
    const assetBytes = assetList.reduce((sum, id) => sum + (blobSizes.get('assets/' + id) || 0), 0);
    if (assetBytes > MAX_ASSET_TOTAL_BYTES) {
      return { ok: false, reason: '导入中止：待恢复原图总量约 '
        + Math.round(assetBytes / 1048576 * 10) / 10 + 'MB，超过 8MB 上限，本地数据未改动' };
    }
    try {
      if (chrome.storage.local.getBytesInUse) {
        const used = await chrome.storage.local.getBytesInUse(null);
        if (used + assetBytes > 10 * 1024 * 1024) {
          return { ok: false, reason: '导入中止：本地存储空间不足（已用约 '
            + Math.round(used / 1048576 * 10) / 10 + 'MB + 原图约 '
            + Math.round(assetBytes / 1048576 * 10) / 10 + 'MB 超 10MB 配额），本地数据未改动' };
        }
      }
    } catch (_) { /* 配额探测失败不阻断，后续写入失败仍有明确报错 */ }
    await mapLimited(assetList, BLOB_CONCURRENCY, async (id) => {
      const text = await fetchBlobText(cfg, repoPath, blobs.get('assets/' + id));
      if (/^data:image\//i.test(text)) assetDataById.set(id, text);
    });

    for (const n of toApply) {
      patch[n.id] = {
        id: n.id,
        title: n.title || '',
        content: n.bodyMd != null ? markdownToHtml(n.bodyMd, assetDataById) : n.contentHtml,
        createdAt: n.createdAt || n.updatedAt || Date.now(),
        updatedAt: n.updatedAt || Date.now(),
        ...(n.deleted ? { deleted: true } : {}),
      };
    }

    // 安全快照：本地非空才需要。优先七牛手动快照（设置页回退列表可恢复），
    // 动态 import 避免与 sync.js 形成静态环；快照跳过/失败则本地键兜底，
    // 两条都失败中止——宁可不导入，也不无保护动本地数据
    let snapshot = 'none';
    if (Object.keys(local).length > 0) {
      try {
        const settings = await getSettings();
        if (settings && settings.ak) {
          const { createSnapshot } = await import('./sync.js');
          const entry = await createSnapshot(settings, { auto: false });
          if (entry) snapshot = 'qiniu:' + entry.key;
        }
      } catch (_) { /* 落到本地兜底 */ }
      if (snapshot === 'none') {
        try {
          await chrome.storage.local.set({
            [IMPORT_SAFETY_KEY]: { at: Date.now(), notes: local },
          });
          snapshot = 'local:' + IMPORT_SAFETY_KEY;
        } catch (e) {
          return {
            ok: false,
            reason: '导入前安全快照失败（七牛未配置且本地兜底写入失败：'
              + ((e && e.message) || e) + '），已中止导入，本地数据未改动',
          };
        }
      }
    }

    // 原图先写（失败只留孤儿键），笔记整表合并写（writeNotesMerged 串行+按
    // updatedAt 合并，与其他窗口并发编辑不互相覆盖）
    if (assetDataById.size) {
      const imgBatch = {};
      for (const [id, data] of assetDataById) imgBatch['img:' + id] = data;
      await chrome.storage.local.set(imgBatch);
    }
    await writeNotesMerged(patch);

    // 导入后触发七牛推送：导入的较新笔记只落本地的话，其他设备拿不到，
    // 本机清数据还会丢导入成果。动态 import 避免静态环；推送失败不回滚
    // 导入（本地已是最新，下次编辑/保存会再推），只在 reason 里注明
    let pushNote = '';
    try {
      const settings = await getSettings();
      if (settings && settings.ak) {
        const { pushAll } = await import('./sync.js');
        await pushAll(settings);
        pushNote = '；已同步推送到七牛云';
      }
    } catch (e) {
      pushNote = '；七牛推送未完成（' + ((e && e.message) || e) + '），下次编辑保存时会自动补推';
    }

    return {
      ok: true,
      added,
      updated,
      skipped,
      assets: assetDataById.size,
      snapshot,
      reason: '导入完成：新增 ' + added + ' 篇、更新 ' + updated + ' 篇、保留本地较新 '
        + skipped + ' 篇、恢复原图 ' + assetDataById.size + ' 张'
        + (snapshot === 'none' ? '' : '；导入前状态已存安全快照（' + snapshot + '）') + pushNote,
    };
  } catch (e) {
    return { ok: false, reason: humanError(e) };
  }
}

// 供设置页调用：cfg 可省略（用已保存的备份配置）或传 {token,owner,repo,branch}
// 覆盖。返回 {ok, reason, added?, updated?, skipped?, assets?, snapshot?}，
// 不抛错（与 runFullBackup 同口径，设置页直接展示 reason）。
// 单飞：与自身并发共享一次执行；全量备份进行中直接拒绝（见上）。
export function importFromGithubBackup(cfg) {
  if (importInFlight) return importInFlight;
  importInFlight = doImportFromGithubBackup(cfg)
    .finally(() => { importInFlight = null; });
  return importInFlight;
}
