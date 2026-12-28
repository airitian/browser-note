// 七牛云 KODO 原生协议访问层：表单上传 + 私有下载 URL + rsf 管理 API（零构建、零依赖）
//
// 历史背景（务必保留这段说明，避免后人再走回头路）：
//   1) 项目最初就用七牛原生协议（表单上传 + 私有下载 URL + rsf 列举）。
//   2) 2026-11 旧 *.hn-bkt.clouddn.com 测试域名被官方回收（CNAME 到
//      127.0.0.1），私有下载全挂；当时无自定义域名，57ca46c/6620d21/
//      0583c9c 改走 S3 兼容接口（AWS SigV4，不依赖 CDN 域名）。
//   3) 随后 S3 下载开始计费 → v0.5.20 回退原生链接协议；数据从
//      z2/browser-note 迁到 na0/video2notehaiwai 并准备自定义域名
//      video.ainitian.cyou，但该域名 DNS 始终是 NXDOMAIN。
//   4) 2026-11-26 用户改用 z2 新空间 video2note-20261123 自带的测试域名
//      towwe5yxn.hn-bkt.clouddn.com：先全量复制 229 个对象（含 141 个
//      video2note/ 文章）再切协议。测试域名证书与域名不匹配（实测
//      ERR_TLS_CERT_ALTNAME_INVALID），故此类域名下载必须走 http；
//      自定义域名仍走 https。这个 scheme 判断不能删，否则下载全挂。
//
// 对外契约（不可破坏）：
//   - uploadJson 返回 {hash, key}（hash 从响应 .hash 取，无则空串）
//   - downloadJson / downloadText 的 404 文案以「下载失败 404」开头；
//     lib/sync.js 的 pullSync 靠它区分「全新用户」与「远端不可达」
//   - listKeys 返回 [{key, fsize, putTime}] 数组（putTime 为 100ns），
//     并挂不可枚举的 .items 自引用，兼容 {items:[...]} 两种读法
const enc = new TextEncoder();

// 超时保护：网络挂起时快速失败并抛出，防止调用方（尤其启动流程）被无限期阻塞。
// 定时器不能在拿到响应头时就清掉——慢滴响应体同样会无限挂起。改为包装
// text/json/arrayBuffer/blob：读完（或失败）才清定时器；超时 abort 会中断
// 正在进行的响应体读取。调用方若始终不读 body，定时器到期 abort 也无害。
export function fetchWithTimeout(url, options = {}, ms = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { ...options, signal: ctrl.signal }).then((res) => {
    for (const m of ['text', 'json', 'arrayBuffer', 'blob']) {
      if (typeof res[m] !== 'function') continue;
      const orig = res[m].bind(res);
      try {
        res[m] = (...args) => orig(...args).finally(() => clearTimeout(timer));
      } catch (_) { /* mock 的 res 可能不可写：退回仅响应头超时 */ }
    }
    return res;
  }, (e) => { clearTimeout(timer); throw e; });
}

// 带 HTTP 状态码的错误：调用方靠 err.status 区分 404（云端尚无此对象）
// 与其他失败（网络/403/5xx），不能只靠文案正则猜
function httpError(message, status) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function bytesToB64url(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  // 七牛要求保留 base64 的 '=' 填充（与官方 SDK 一致），只替换 +/ 为 -_
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_');
}

async function hmacSha1(key, data) {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(key),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(data));
  return new Uint8Array(sig);
}

// ===== 上传（表单直传）=====
// 生成上传凭证：<AccessKey>:<encodedSign>:<encodedPutPolicy>
// 注意：上传凭证没有 "QBox " 前缀（那是管理 API 的签名格式）
export async function makeUploadToken(ak, sk, scope, deadline) {
  const policy = JSON.stringify({ scope, deadline });
  const encPolicy = bytesToB64url(enc.encode(policy));
  const sign = await hmacSha1(sk, encPolicy);
  const encSign = bytesToB64url(sign);
  return ak + ':' + encSign + ':' + encPolicy;
}

const UPLOAD_HOSTS = {
  z0: 'https://upload.qiniup.com',
  z1: 'https://upload-z1.qiniup.com',
  z2: 'https://upload-z2.qiniup.com',
  na0: 'https://upload-na0.qiniup.com',
  as0: 'https://upload-as0.qiniup.com',
};

export function uploadHost(region) {
  return UPLOAD_HOSTS[region] || 'https://upload.qiniup.com';
}

// 上传任意 JSON 对象到 bucket 的指定 key（七牛表单上传）。
// scope 用 '<bucket>:<key>' 而非整个 bucket：只允许覆盖这一个 key，
// 泄露凭证时把损害面压到最小；sync.js 各处的覆盖写需求也完全满足。
export async function uploadJson(key, obj, settings) {
  const scope = settings.bucket + ':' + key;
  const deadline = Math.floor(Date.now() / 1000) + 3600;
  const token = await makeUploadToken(settings.ak, settings.sk, scope, deadline);
  const blob = new Blob([JSON.stringify(obj)], { type: 'application/json' });
  const form = new FormData();
  form.append('token', token);
  form.append('key', key);
  form.append('file', blob);
  const res = await fetchWithTimeout(uploadHost(settings.region), {
    method: 'POST', body: form,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw httpError('上传失败 ' + res.status + ' ' + text, res.status);
  }
  // 200 不等于写成功：代理/CDN 可能返回 200 的 HTML/空体。必须校验响应
  // 是 JSON 且 key 与请求一致（或至少带 hash），否则按失败抛错，
  // 免得调用方落「已同步」假绿而对象实际没写进去
  const text = await res.text().catch(() => '');
  let data = null;
  try { data = JSON.parse(text); } catch (_) { /* 下面统一抛错 */ }
  if (!data || typeof data !== 'object' || (data.key !== key && !data.hash)) {
    throw httpError('上传响应异常（200 但无 key/hash 确认）：' + text.slice(0, 200), res.status);
  }
  if (data.key && data.key !== key) {
    throw httpError('上传响应 key 不一致：期望 ' + key + '，实际 ' + data.key, res.status);
  }
  return { hash: data.hash || '', key };
}

// ===== 下载（私有 URL 签名）=====
// 构造七牛私有下载链接并 GET。签名串是【带 ?e= 的完整 URL】，
// hmacSha1(SK, urlWithE) → base64url（保留 '=' 填充），
// 拼成 &token=<AK>:<encSign>。
// scheme 统一 https（见 downloadScheme 注释）；签名串包含 scheme:// 前缀。
// 404 文案必须以「下载失败 404」开头——sync.js 的 pullSync 依赖它区分
// 「云端无索引（全新用户）」与「远端不可达」，这个契约不能改。
export function downloadScheme(domain) {
  // 统一 https（manifest 已配 https://*.clouddn.com/* 通配权限）：旧版
  // clouddn 测试域名走 http 明文，签名 URL 在链路上可被截获重放（600 秒
  // 有效期）。测试域名证书不匹配的历史问题若复现，下载会明确失败而非
  // 静默明文，届时应换自定义域名而不是退回 http
  return 'https';
}

// 域名规范化：去 scheme/尾斜杠、主机名小写，避免用户填法差异导致签名串
// 与实际请求 URL 不一致（fetch 会自行规范化，签名不会）
export function normalizeDomain(domain) {
  return String(domain || '').trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

async function privateGet(key, settings) {
  const domain = normalizeDomain(settings.domain);
  // key 逐段编码：中文/空格/?# 等字符不编码会串路径或与签名串不一致；
  // 正常 key（notes/<id>.json 等）编码后不变
  const encKey = String(key).split('/').map(encodeURIComponent).join('/');
  const base = downloadScheme(domain) + '://' + domain + '/' + encKey;
  const deadline = Math.floor(Date.now() / 1000) + 600;
  const urlWithE = base + '?e=' + deadline;
  const sign = await hmacSha1(settings.sk, urlWithE);
  const encSign = bytesToB64url(sign);
  const url = urlWithE + '&token=' + settings.ak + ':' + encSign;
  const res = await fetchWithTimeout(url);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw httpError('下载失败 ' + res.status + (text ? ' ' + text : ''), res.status);
  }
  return res;
}

// 下载 JSON 对象（私有 URL + JSON.parse）
export async function downloadJson(key, settings) {
  const res = await privateGet(key, settings);
  // 先 text 再 parse：旧版先 res.json() 失败再 res.text() 回退，真实
  // Response 的 body 已被 json() 消费，text() 必抛 body-used，掩盖真实
  // 原因（如响应体中途断流也报「不是合法 JSON」）。text 一次读完，
  // 解析失败带正文片段；读取本身失败（断流）原样抛出不误归类
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    // 内容损坏 ≠ 对象不存在：不带 404 状态，调用方不得把它当空数据覆盖写
    const err = new Error('下载内容不是合法 JSON：' + String(text).slice(0, 120));
    err.code = 'invalid-json';
    throw err;
  }
}

// 下载纯文本（Markdown 文章，私有 URL + res.text()）
export async function downloadText(key, settings) {
  const res = await privateGet(key, settings);
  return res.text();
}

// ===== 管理 API（QBox 签名）=====
// 管理 API 的签名串为「path + query + '\n'」（以换行结尾），与下载/上传的签名格式不同。
// 返回 <AK>:<encSign>，"QBox " 前缀由调用方在请求头添加
export async function makeQBoxToken(ak, sk, signStr) {
  const sign = await hmacSha1(sk, signStr);
  return ak + ':' + bytesToB64url(sign);
}

// region → rsf 管理 API 域名。当前空间在 z2（华南），走 rsf.qiniuapi.com；
// na0 北美空间（历史迁移源）仍保留映射，便于临时探针跨区读取。
const RSF_HOSTS = {
  z0: 'rsf.qiniuapi.com',
  z1: 'rsf-z1.qiniuapi.com',
  z2: 'rsf.qiniuapi.com',
  na0: 'rsf-na0.qiniuapi.com',
  as0: 'rsf-as0.qiniuapi.com',
};

export function rsfHost(region) {
  return RSF_HOSTS[region] || RSF_HOSTS.z2;
}

// ===== 删除对象（rs 管理 API）=====
// POST https://rs.qiniuapi.com/delete/<urlsafe_b64(bucket:key)>
// 签名串 = path + '\n'（与 rsf list 同款 QBox 规则，但 host 是 rs.qiniuapi.com）
// 实测可用（返回 200；612 = no such file 也算鉴权已过、对象已不存在）。
// 历史记录里的「delete 401」是 host/签名串用错，不是权限问题。
// CORS：rs.qiniuapi.com 未验证带 CORS 头，但扩展页面/SW 走 host_permissions
// 即可跨域（manifest 已含 https://rs.qiniuapi.com/*）。
export async function deleteObject(key, settings) {
  const encPath = bytesToB64url(enc.encode(settings.bucket + ':' + key));
  const path = '/delete/' + encPath;
  const token = await makeQBoxToken(settings.ak, settings.sk, path + '\n');
  const res = await fetchWithTimeout('https://rs.qiniuapi.com' + path, {
    method: 'POST',
    headers: { Authorization: 'QBox ' + token },
  });
  // 612 = no such file：对象已不存在即达到删除目的（可能已被另一台设备
  // 删掉），算成功；否则 wipe 会因「已不存在」判失败反复重试
  if (res.status === 612) return true;
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw httpError('删除失败 ' + res.status + (text ? ' ' + text : ''), res.status);
  }
  return true;
}

// 列举空间文件（rsf 管理 API）。返回兼容双形状的结果：
//   - 数组本体为 [{key, fsize, putTime}]（putTime 保持 100ns 原始单位）
//   - 同时挂不可枚举的 .items 自引用，兼容 {items:[...]} 的读法
// CORS：rsf.qiniuapi.com / rsf-na0.qiniuapi.com 实测带 Access-Control-Allow-Origin: *
// 默认 region 用 z2（当前空间所在区域）。
export async function listKeys(ak, sk, { bucket, prefix = '', limit = 1000, region = 'z2' } = {}) {
  // limit 是单页大小：rsf 超过一页时返回 marker，必须跟随分页列举完整。
  // 旧版只取第一页（字典序最旧的 1000 个）——live 快照超 1000 份时
  // wipe 只删最旧一批便报成功，残留新快照让清空数据复活；pull 也只看旧批。
  const all = [];
  let marker = '';
  for (let page = 0; page < 100; page++) { // 上限 100 页防 marker 死循环
    let signStr = '/list?bucket=' + encodeURIComponent(bucket) + '&limit=' + limit;
    if (prefix) signStr += '&prefix=' + encodeURIComponent(prefix);
    if (marker) signStr += '&marker=' + encodeURIComponent(marker);
    const token = await makeQBoxToken(ak, sk, signStr + '\n');
    const res = await fetchWithTimeout('https://' + rsfHost(region) + signStr, {
      headers: { Authorization: 'QBox ' + token },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw httpError('列举失败 ' + res.status + ' ' + text, res.status);
    }
    const data = await res.json();
    if (Array.isArray(data.items)) all.push(...data.items);
    marker = data.marker || '';
    if (!marker) break;
    if (page === 99) {
      // 100 页仍有 marker：列表残缺。静默返回会让 wipe 误报删干净、
      // pull 只看旧批，必须抛错让调用方知道列举不完整
      throw httpError('列举结果超过 100 页上限，列表不完整，已中止', 0);
    }
  }
  // 不可枚举自引用：JSON.stringify / deepEqual / Object.keys 仍按数组语义，
  // 但 result.items 也能读到同一数组（兼容 {items:[...]} 读法）
  Object.defineProperty(all, 'items', { value: all, enumerable: false, configurable: true });
  return all;
}
