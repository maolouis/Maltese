// 第三方插件页面（独立插件窗口 / 主 Tab / 固定窗 iframe）共享的隔离参数。
//
// - sandbox 不含 allow-same-origin：页面落在 opaque origin，拿不到宿主
//   localStorage，也不能以宿主身份访问 asset.localhost 上的其它文件。
// - csp 默认禁网（connect-src 'none'、frame-src 'none' 等），只允许页面
//   自身相对资源从 asset 协议加载；WebView2 实测后统一用以下 origin 列表。
export const PLUGIN_IFRAME_SANDBOX = "allow-scripts allow-forms allow-popups";

export const PLUGIN_IFRAME_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' http://asset.localhost https://asset.localhost asset: data: blob:",
  "style-src 'unsafe-inline' http://asset.localhost https://asset.localhost asset: data: blob:",
  "img-src 'self' data: blob: http://asset.localhost https://asset.localhost asset:",
  "font-src 'self' data: http://asset.localhost https://asset.localhost",
  "media-src 'self' data: blob: http://asset.localhost https://asset.localhost",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "worker-src 'none'",
].join("; ");

export function hasSameOriginSandbox(sandbox: string): boolean {
  return sandbox.split(/\s+/).includes("allow-same-origin");
}