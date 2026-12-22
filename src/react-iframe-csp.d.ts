import "react";

// Chromium / WebView2 的 iframe 支持 `csp` 属性（限制被嵌入页面加载来源），
// 但当前 @types/react 的 IframeHTMLAttributes 尚未收录，这里做类型合并。
declare module "react" {
  interface IframeHTMLAttributes<T> {
    csp?: string;
  }
}