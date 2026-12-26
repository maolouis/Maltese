//! Shared local browser discovery; callers decide ordering and policy.
use std::{
    path::{Path, PathBuf},
    process::Command,
};
#[cfg(windows)]
use std::os::windows::process::CommandExt;

pub fn candidate_paths() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(value) = std::env::var_os("MALTESE_TEST_BROWSER_PATH") {
        candidates.push(PathBuf::from(value));
        #[cfg(test)]
        return candidates;
    }
    for root in [
        std::env::var_os("PROGRAMFILES"),
        std::env::var_os("PROGRAMFILES(X86)"),
        std::env::var_os("LOCALAPPDATA"),
    ]
    .into_iter()
    .flatten()
    {
        let root = PathBuf::from(root);
        candidates.push(root.join("Google/Chrome/Application/chrome.exe"));
        candidates.push(root.join("Microsoft/Edge/Application/msedge.exe"));
        candidates.push(root.join("Programs/Google/Chrome/Application/chrome.exe"));
        candidates.push(root.join("Microsoft/Edge/Application/msedge.exe"));
    }
    #[cfg(target_os = "macos")]
    {
        for app_root in [
            PathBuf::from("/Applications"),
            std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default().join("Applications"),
        ] {
            candidates.push(app_root.join("Google Chrome.app/Contents/MacOS/Google Chrome"));
            candidates.push(app_root.join("Microsoft Edge.app/Contents/MacOS/Microsoft Edge"));
        }
    }
    candidates
}

/// Unlike video discovery, computer-use candidates prefer Edge across all roots.
pub fn computer_use_candidates() -> Vec<PathBuf> {
    let mut candidates = candidate_paths();
    candidates.sort_by_key(|path| {
        if path
            .file_name()
            .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("msedge.exe"))
        {
            0
        } else {
            1
        }
    });
    candidates
}

/// Version information must be present and at least the supported minimum.
pub fn supported_major(major: Option<u32>, minimum: u32) -> bool {
    major.is_some_and(|major| major >= minimum)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_or_old_browser_is_rejected() {
        assert!(!supported_major(None, 120));
        assert!(!supported_major(Some(119), 120));
        assert!(supported_major(Some(120), 120));
    }
}

#[cfg(windows)]
pub fn browser_major_version(path: &Path) -> Option<u32> {
    let escaped = path.to_string_lossy().replace('\'', "''");
    let script = format!("(Get-Item -LiteralPath '{escaped}').VersionInfo.ProductMajorPart");
    let output = Command::new("powershell.exe")
        .creation_flags(0x08000000)
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8_lossy(&output.stdout).trim().parse().ok()
}

#[cfg(not(windows))]
pub fn browser_major_version(path: &Path) -> Option<u32> {
let output = Command::new(path).arg("--version").output().ok()?;
if !output.status.success() {
    return None;
}
let text = String::from_utf8_lossy(&output.stdout);
text.split_whitespace()
    .find(|token| token.contains('.'))
    .and_then(|token| token.split('.').next())
    .and_then(|major| major.parse::<u32>().ok())
}