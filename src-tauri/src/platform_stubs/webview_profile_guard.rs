//! 非 Windows 平台的 WebView2 profile 守卫空实现。
//!
//! WebView2 是 Windows 专属运行时；macOS 使用 WKWebView，不存在 `EBWebView` 独占锁问题。

#![allow(dead_code)]

use std::path::{Path, PathBuf};

pub fn is_fallback_webview_profile() -> bool {
    false
}

pub fn default_webview2_user_data_dir(identifier: &str) -> PathBuf {
    crate::paths::data_root().join(format!("{identifier}-webview"))
}

pub fn probe_webview2_dir_available(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir)
        .map_err(|error| format!("创建 WebView 数据目录 {} 失败：{error}", dir.display()))
}

pub fn fallback_candidates(data_root: &Path, identifier: &str) -> Vec<PathBuf> {
    vec![data_root.join(format!("{identifier}-webview-fallback"))]
}

pub fn ensure_main_webview2_profile(_identifier: &str, data_root: &Path) -> PathBuf {
    data_root.to_path_buf()
}
