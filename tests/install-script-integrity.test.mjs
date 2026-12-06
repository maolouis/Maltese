import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

const rust = read("../src-tauri/src/douyin_open_cli_commands.rs");
const api = read("../src/plugins/douyin/douyinApi.ts");
const panel = read("../src/plugins/douyin/DouyinOpenCliPlugin.tsx");

const PINNED_SHA256 = "9aaf1d088e26bc2d509abb5dd8c8e07f3c8ae0f29698ca5175b6e91041b15cb2";

test("远程 install.ps1 有固定 SHA-256 白名单，校验不通过即拒绝执行", () => {
  assert.match(rust, /INSTALL_SCRIPT_SHA256_ALLOWLIST/);
  assert.match(
    rust,
    /verify_install_script\(&script_bytes, INSTALL_SCRIPT_SHA256_ALLOWLIST\)\?/,
  );
  assert.match(rust, /INSTALL_HASH_MISMATCH/);
  assert.ok(rust.includes(PINNED_SHA256), "pinned sha256 missing");
});

test("安装脚本来源限定为抖音官方 HTTPS CDN，其他主机和明文 HTTP 一律拒绝", () => {
  assert.match(rust, /INSTALL_ALLOWED_HOSTS/);
  assert.match(rust, /INSTALL_SOURCE_REJECTED/);
  assert.match(rust, /url\.scheme\(\)\s*==\s*"https"/);
  assert.match(rust, /ensure_install_source\(response\.url\(\)\)\?/);
});

test("安装命令必须显式 confirmed，未确认直接返回 CONFIRMATION_REQUIRED", () => {
  assert.match(rust, /pub async fn douyin_cli_install\(confirmed: bool\)/);
  assert.match(rust, /if !confirmed/);
  assert.match(rust, /CONFIRMATION_REQUIRED/);
});

test("前端安装必须经过二次确认框，且只有确认后才把 confirmed=true 传给后端", () => {
  assert.match(
    api,
    /install: \(confirmed: boolean\) => call<InstallResult>\("douyin_cli_install", \{ confirmed \}\)/,
  );
  assert.match(panel, /requestInstall\("install"\)/);
  assert.match(panel, /requestInstall\("update"\)/);
  assert.match(panel, /action: \(\) => runInstall\(mode, true\)/);
  assert.doesNotMatch(panel, /onClick=\{\(\) => void runInstall\(/);
});

test("错误码把期望/实际哈希等可行动细节带到界面", () => {
  assert.match(api, /INSTALL_HASH_MISMATCH/);
  assert.match(api, /INSTALL_SOURCE_REJECTED/);
  assert.match(api, /normalized\.detail/);
});
