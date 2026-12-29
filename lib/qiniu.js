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
//   - downloadJson / downloadText 先走 CDN 域名（privateGet），失败自动回退
//     S3 兼容接口（s3GetText）；只有 S3 明确 404 才抛「下载失败 404」开头的错误，
//     双通道都失败抛 status=0 的聚合错误——lib/sync.js 的 pullSync 靠 404
//     区分「全新用户」与「远端不可达」，聚合错误绝不能被当成 404
//   - listKeys 返回 [{key, fsize, putTime}] 数组（putTime 为 100ns），
//     并挂不可枚举的 .items 自引用，兼容 {items:[...]} 两种读法
//
// 2026-12-28：z2 空间的内置测试域名 towwe5yxn.hn-bkt.clouddn.com 已被七牛回收
// （nslookup 已是 testdomain-offline.qiniu.in → 127.0.0.1），CDN 私有下载全挂；
// 而 rsf 列举与表单上传仍正常。故新增 S3 下载兜底（见下方「S3 兼容通道」段），
// 上传链路不动（表单上传免费，S3 下载按量计费且量极小）。
//
// 2026-12-29：v0.7.10 上线后仍间歇「同步失败」——v0.7.9 误把测试域名也改走 https
// （证书不匹配 → CDN 全挂），流量全压 S3 而 S3 在 Chrome 中间歇失败。downloadScheme
// 恢复「*.clouddn.com → http，自定义域名 → https」；manifest 补 http://*.clouddn.com/*
// 权限；拉取失败详情写入 pullSyncState/liveSyncStatus，便于定位剩余失败。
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
// scheme 由 downloadScheme(domain) 决定，签名串必须与实际请求 URL 同一 scheme。
// 404 文案必须以「下载失败 404」开头——sync.js 的 pullSync 依赖它区分
// 「云端无索引（全新用户）」与「远端不可达」，这个契约不能改。
export function downloadScheme(domain) {
  // 七牛测试域名（*.clouddn.com，含 *.hn-bkt.clouddn.com）的证书与域名不匹配：
  // https 实测报 ERR_CERT_COMMON_NAME_INVALID / ERR_TLS_CERT_ALTNAME_INVALID，
  // 私有下载只能走 http（签名 URL 自带 600 秒时效 + 私有 token，不是裸明文）。
  // v0.7.9 曾把这里统一改成 https → CDN 主通道 100% 失败，只能全靠 S3 兜底，
  // 而 S3 在 Chrome 里间歇失败（2026-12-29 又报「同步失败」）——这个判断不能删。
  // 绑定自定义域名（已配 HTTPS 证书）后仍走 https。
  return /\.clouddn\.com$/i.test(String(domain || '')) ? 'http' : 'https';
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

// ===== S3 兼容通道（CDN 下载失败时的兜底）=====
// Kodo 的 S3 兼容接口（path-style：https://s3.<s3Region>.qiniucs.com/<bucket>/<key>，
// AWS SigV4 签名）不依赖任何绑定 CDN 域名即可读对象。只作下载兜底：配置了可用
// 自定义域名时仍优先走 CDN（零费用）；CDN 挂了（如测试域名被回收）或返回非 2xx
// 才改走 S3。签名与参数沿用 2026-11 已实测通过的历史实现（57ca46c/6620d21，
// 后因 S3 下载计费回退原生链接协议）。
const S3_REGIONS = {
  z0: 'cn-east-1',
  z1: 'cn-north-1',
  z2: 'cn-south-1',
  na0: 'us-north-1',
  as0: 'ap-southeast-1',
};
// 空 body 的 SHA-256（GET 的 payload hash）
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

function s3Context(settings = {}) {
  // s3Region 显式指定优先；否则按旧 region 映射；兜底 cn-south-1（z2）
  const region = settings.s3Region || S3_REGIONS[settings.region] || 'cn-south-1';
  return { region, host: 's3.' + region + '.qiniucs.com' };
}

// RFC3986 编码：encodeURIComponent 漏掉 !'()* 这几个非保留字符，SigV4 要求一并编码
function awsEncode(s) {
  return encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => (
    '%' + c.charCodeAt(0).toString(16).toUpperCase()
  ));
}

// path-style 对象路径：每段单独编码，保留 '/' 分隔符
function s3ObjectPath(bucket, key) {
  return '/' + awsEncode(bucket) + '/' + String(key).split('/').map(awsEncode).join('/');
}

function bytesToHex(bytes) {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

async function sha256Hex(str) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(str));
  return bytesToHex(new Uint8Array(digest));
}

async function hmacSha256(key, data) {
  const raw = typeof key === 'string' ? enc.encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey(
    'raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(data));
  return new Uint8Array(sig);
}

// 生成 SigV4 请求头（Authorization / X-Amz-Date / X-Amz-Content-Sha256）。
// 不返回 Host：浏览器禁止 fetch 手动设置 Host 头，URL 里的主机名与签名串里的
// host 保持一致即可。
async function awsSigV4Headers({ method, host, path, query = '', payload = '', ak, sk, region }) {
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = payload ? await sha256Hex(payload) : EMPTY_SHA256;
  const canonicalHeaders = 'host:' + host + '\n'
    + 'x-amz-content-sha256:' + payloadHash + '\n'
    + 'x-amz-date:' + amzDate + '\n';
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [method, path, query, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = dateStamp + '/' + region + '/s3/aws4_request';
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonicalRequest)].join('\n');
  const kDate = await hmacSha256('AWS4' + sk, dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, 's3');
  const kSigning = await hmacSha256(kService, 'aws4_request');
  const signature = bytesToHex(await hmacSha256(kSigning, stringToSign));
  return {
    Authorization: 'AWS4-HMAC-SHA256 Credential=' + ak + '/' + scope
      + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature,
    'X-Amz-Date': amzDate,
    'X-Amz-Content-Sha256': payloadHash,
  };
}

async function s3GetText(key, settings) {
  const { region, host } = s3Context(settings);
  const path = s3ObjectPath(settings.bucket, key);
  const headers = await awsSigV4Headers({
    method: 'GET', host, path, ak: settings.ak, sk: settings.sk, region,
  });
  const res = await fetchWithTimeout('https://' + host + path, { headers });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw httpError('下载失败 ' + res.status + (text ? ' ' + text : ''), res.status);
  }
  return res.text();
}

// 读取对象正文：CDN 域名优先，失败回退 S3。
// 错误口径：S3 明确 404＝对象确实不存在 → 原样抛（status=404、文案「下载失败 404…」）；
// 其余双通道失败 → 抛 status=0 的聚合错误，绝不伪装成 404 让推送闸门放行。
async function downloadTextWithFallback(key, settings) {
  let cdnErr = null;
  try {
    const res = await privateGet(key, settings);
    return await res.text();
  } catch (e) {
    cdnErr = e;
  }
  try {
    return await s3GetText(key, settings);
  } catch (s3Err) {
    if (s3Err && s3Err.status === 404) throw s3Err;
    const detail = (e) => (e && e.status ? '[' + e.status + '] ' : '') + String((e && e.message) || e);
    throw httpError('下载失败：CDN 与 S3 通道均不可用（CDN ' + detail(cdnErr)
      + '；S3 ' + detail(s3Err) + '）', 0);
  }
}

// 下载 JSON 对象（CDN 优先 + S3 兜底）
export async function downloadJson(key, settings) {
  // 先 text 再 parse：真实 Response 的 body 只能读一次，json() 失败后再 text()
  // 必抛 body-used，掩盖真实原因。text 一次读完并统一走回退逻辑，
  // 解析失败带正文片段；读取本身失败（断流）原样抛出不误归类
  const text = await downloadTextWithFallback(key, settings);
  try {
    return JSON.parse(text);
  } catch (e) {
    // 内容损坏 ≠ 对象不存在：不带 404 状态，调用方不得把它当空数据覆盖写
    const err = new Error('下载内容不是合法 JSON：' + String(text).slice(0, 120));
    err.code = 'invalid-json';
    throw err;
  }
}

// 下载纯文本（Markdown 文章；CDN 优先 + S3 兜底）
export async function downloadText(key, settings) {
  return downloadTextWithFallback(key, settings);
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
