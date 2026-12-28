// 七牛云同步配置模板。
// 使用方法：复制本文件为 lib/config.js，填入你自己的七牛密钥。
// 注意：不要把真实密钥填进本模板文件——本文件会入库，填了等于公开密钥。
//   - lib/config.js 已被 .gitignore 排除，不会入库
//   - 全部留空也可正常运行：扩展进入「仅本地」模式，笔记只存浏览器本地，
//     之后随时可在扩展设置页（右键工具栏图标 → 选项）补填密钥开启云同步
// 密钥获取：七牛云控制台 → 个人中心 → 密钥管理
export const DEFAULT_SETTINGS = {
  ak: '',
  sk: '',
  bucket: '',
  domain: '',     // 空间域名；七牛内置测试域名（*.hn-bkt.clouddn.com）证书不匹配，必须走 http
  region: 'z2',   // 上传区域：z0 华东 / z1 华北 / z2 华南 / na0 北美 / as0 东南亚
                  // 注意：region 同时决定上传域名与 rsf 列举域名（z2 → upload-z2 / rsf.qiniuapi.com）
};
