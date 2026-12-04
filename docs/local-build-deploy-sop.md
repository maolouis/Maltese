# 本地打包与本地上线 SOP（Maltese）

> 适用：在 Windows 实机（当前机器 `<env>`）把某一版本重新打包，并部署到本地安装目录 `E:\Maltese2` 做验证。
> 不涉及：改版本号、提交、推送、打 GitHub Release（这些属于「发版」，见第 8 节，默认不做）。
> 本文以 2.0.6 为例；其它版本把 `2.0.6` 全局替换即可。

---

## 0. 环境基线

| 项 | 值 / 位置 | 说明 |
| --- | --- | --- |
| 仓库 | `E:\Maltese` | 构建根目录 |
| 本地安装目录 | `E:\Maltese2` | 注册表里的 `InstallLocation`，日常验证用这一份 |
| Node | `E:\node.js\node.exe`（v26.x） | PATH 里的 `node` 可能是沙箱 v22，构建时**显式用绝对路径** |
| pnpm | `E:\node.js\pnpm.cmd`（12.16.1） | 11-20 依赖事故后恢复的 shim，默认 PATH 里没有 |
| cargo | 1.99.x | `cargo check` / 构建用 |
| 签名材料 | `%USERPROFILE%\.tauri\maltese\updater.key` / `.key.pub` / `password.txt` | `password.txt` 是**64 位十六进制明文口令**，不是 DPAPI 密文 |

> ⚠️ `password.txt` 用 `ConvertTo-SecureString` 去解必然报 `cryptographic operation` 错误——它本来就不是 DPAPI blob。
> 直接把它当字符串当口令用即可（`Get-Content ... -Raw` 后 `.Trim()`）。

---

## 1. 前置检查（30 秒）

```powershell
cd E:\Maltese
# 版本号五处必须一致：package.json / tauri.conf.json / Cargo.toml / Cargo.lock / README 徽章
(Get-Content package.json -Raw | ConvertFrom-Json).version
(Get-Content src-tauri\tauri.conf.json -Raw | ConvertFrom-Json).version
Select-String -Path src-tauri\Cargo.toml -Pattern '^version'
Select-String -Path README.md -Pattern 'version-2\.0\.'

# 工具链
& E:\node.js\node.exe -v
& E:\node.js\pnpm.cmd -v
Test-Path node_modules\typescript
Test-Path pnpm-lock.yaml
```

红线：
- **不得删除** `node_modules` / `pnpm-lock.yaml` / `%APPDATA%\npm` / `%LOCALAPPDATA%\pnpm` / `corepack` / `E:\.pnpm-store`。
- 只允许清理 `dist\`、`release\`、`dist-plugins\`、`src-tauri\target\release\bundle\`、`.tmp-*`。

---

## 2. 前端构建

```powershell
cd E:\Maltese
$env:TEMP='E:\Maltese\.tmp-build'; $env:TMP=$env:TEMP
node node_modules\vite\bin\vite.js build        # 等价 pnpm build 的后半段
# 需要类型检查时：node node_modules\typescript\bin\tsc --noEmit
```

产物：`dist\index.html` + `dist\assets\**`。

> 不要在 `tauri build` 里让它跑 `beforeBuildCommand`（默认是 `pnpm build`，PATH 里没有 pnpm）。用第 3 节的覆盖层把该钩子置空。

---

## 3. 打包（NSIS 安装包 + 签名）

### 3.1 覆盖层配置

`src-tauri\tauri.release.conf.json`（**被 .gitignore 忽略，属于本机私有文件**，需存在且内容如下）：

```json
{
  "plugins": {
    "updater": {
      "pubkey": "<updater.key.pub 的整段 base64>"
    }
  },
  "bundle": { "createUpdaterArtifacts": true },
  "build": { "beforeBuildCommand": "", "frontendDist": "../dist" }
}
```

- `pubkey` 必须与 `~\.tauri\maltese\updater.key.pub` 完全一致；换过密钥对会让老客户端拒绝更新。
- 文件不存在时可用 `node scripts\prepare-release-config.mjs` 生成（读 `TAURI_UPDATER_PUBKEY`）。

### 3.2 构建命令

```powershell
cd E:\Maltese
$env:TEMP='E:\Maltese\.tmp-build'; $env:TMP=$env:TEMP
$env:TAURI_SIGNING_PRIVATE_KEY=(Get-Content "$env:USERPROFILE\.tauri\maltese\updater.key" -Raw)
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD=(Get-Content "$env:USERPROFILE\.tauri\maltese\password.txt" -Raw).Trim()
node node_modules\@tauri-apps\cli\tauri.js build --config src-tauri/tauri.release.conf.json --bundles nsis
```

要点：
- 私钥必须走 `TAURI_SIGNING_PRIVATE_KEY`（内容），**只设 `TAURI_SIGNING_PRIVATE_KEY_PATH` 不生效**，会报 `A public key has been found, but no private key`。
- 产物：
  - `src-tauri\target\release\maltese-assistant.exe`（32 MB 左右）
  - `src-tauri\target\release\bundle\nsis\Maltese_2.0.6_x64-setup.exe`（约 51 MiB）
  - 同目录 `Maltese_2.0.6_x64-setup.exe.sig`
- 重新打包**不是比特级可复现**（NSIS 内嵌时间戳），同一份源码两次构建 SHA-256 会不同；比对版本请以「源码 + 版本号」为准。

---

## 4. 组装本地发布目录（可选，纯本地留档）

```powershell
cd E:\Maltese
$ver='2.0.6'; $out="release\v$ver"; New-Item -ItemType Directory -Force $out | Out-Null
$nsis='src-tauri\target\release\bundle\nsis'
Copy-Item "$nsis\Maltese-$ver-x64-setup.exe","$nsis\Maltese-$ver-x64-setup.exe.sig" -Destination $out -Force
Copy-Item 'src-tauri\target\release\maltese-assistant.exe' -Destination "$out\Maltese-assistant.exe" -Force
node scripts\make-latest-json.mjs --notes-file docs\releases\v2.0.6.md
Copy-Item "$nsis\latest.json" -Destination $out -Force
```

便携 zip（`maltese-assistant-v2.0.6-win64.zip`）：

```powershell
$stage='.tmp-build\portable'; Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory $stage | Out-Null
Copy-Item 'src-tauri\target\release\maltese-assistant.exe' "$stage\Maltese-assistant.exe"
robocopy assets\pets "$stage\resources\assets\pets" /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory((Resolve-Path $stage).Path,
  (Join-Path (Resolve-Path 'release').Path 'maltese-assistant-v2.0.6-win64.zip'),
  [IO.Compression.CompressionLevel]::Fastest, $false)   # 第三个参数 baseDirectory 必须 false
```

> 坑：`src-tauri\target\release\resources\assets` 可能是空目录（资源只打进安装包），
> 便携包必须从仓库 `assets\pets` 复制，否则只有 exe、没有表情包。

校验（Defender 扫描 + SHA-256）：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\verify-release-artifacts.ps1 `
  release\v2.0.6\Maltese-2.0.6-x64-setup.exe release\maltese-assistant-v2.0.6-win64.zip
```

---

## 5. 本地上线（部署到 `E:\Maltese2`）

### 5.1 方式 A：覆盖式（推荐，快且可控）

```powershell
# 1) 先彻底停干净：主进程 + 它派生的 WebView2 子进程
Get-Process -Name '*maltese*' -ErrorAction SilentlyContinue | Stop-Process -Force
Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" |
  Where-Object { $_.CommandLine -like '*com.maolouis.maltese*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 3

# 2) 备份旧 exe（保留历史，便于回滚）
Copy-Item 'E:\Maltese2\maltese-assistant.exe' "E:\Maltese2\maltese-assistant.exe.bak-$(Get-Date -Format yyyyMMdd-HHmm)" -Force

# 3) 覆盖 exe 与素材
Copy-Item 'E:\Maltese\src-tauri\target\release\maltese-assistant.exe' 'E:\Maltese2\maltese-assistant.exe' -Force
robocopy 'E:\Maltese\assets\pets' 'E:\Maltese2\resources\assets\pets' /MIR /NFL /NDL /NJH /NJS /NP | Out-Null

# 4) 清运行态残留
Remove-Item 'E:\Maltese2\data\instance.lock' -Force -ErrorAction SilentlyContinue
```

### 5.2 方式 B：安装器

双击 `release\v2.0.6\Maltese-2.0.6-x64-setup.exe`，安装目录选 `E:\Maltese2`（它会写 HKCU 卸载项，把注册表里的版本从旧的 0.2.3 更新为 2.0.6）。

> 自动化环境下用 `Start-Process ... -ArgumentList '/S','/D=E:\Maltese2'` 试过：进程不落地、脚本侧一直阻塞（没有出现安装进程，也没有 UAC 框）。要装请人工双击；批量部署一律走方式 A。

### 5.3 启动前必查（卡死排查）

「双击没反应、进程在但不显示窗口」的**真实原因**是上一步被强杀后残留的 `msedgewebview2.exe` 子进程仍占着 `%LOCALAPPDATA%\com.maolouis.maltese\EBWebView` 配置目录，新实例等锁等不到，主线程一直不响应。

判断特征：
- 进程在、`Responding=False`、CPU 几乎不动、内存 38–58 MB；
- 有窗口但 `IsWindowVisible=False`（主宠窗口 rect 例如 `-265,854,0,1080`）；
- `Get-Content data\instance.lock` 报「另一个程序已锁定文件的一部分」。

处理：按 5.1 第 1 步把 WebView2 子进程一起杀掉，再启动即可（实测 3 秒内 `Responding=True`）。

### 5.4 构建后清缓存（必须，2026-12-04 主人指令）

构建/打包/冒烟一结束就清，别等磁盘满了再救：

```powershell
# 只清本次构建的 target/cache，保留 worktree、release 产物与依赖
$dirs = @('F:\temp\maltese-xxx-target','F:\temp\maltese-xxx-cache')
foreach ($p in $dirs) {
  if (Test-Path -LiteralPath $p) {
    $m = Get-ChildItem $p -Recurse -Force -ErrorAction SilentlyContinue |
      Measure-Object -Property Length -Sum
    "DEL $p  $([math]::Round($m.Sum/1MB,1)) MB / $($m.Count) files"
    cmd /c "rd /s /q `"$p`""
  }
}
# 仓库侧只清调试缓存；不要碰 target\release 里已验收的 exe
Remove-Item 'E:\Maltese\src-tauri\target\debug' -Recurse -Force -ErrorAction SilentlyContinue
```

- **禁止**删除 `node_modules`、锁文件、`%APPDATA%\npm`、`%LOCALAPPDATA%\pnpm`、`E:\.pnpm-store`、
  git worktree、源码 checkout 与 `release/`。
- 清理日志写 `.tmp-build/clean-<timestamp>.log`（含绝对路径、体积、文件数、清理前后剩余空间）。

---

## 6. 验收清单

```powershell
cd E:\Maltese2
$p=Start-Process -FilePath 'E:\Maltese2\maltese-assistant.exe' -WorkingDirectory 'E:\Maltese2' -PassThru
foreach ($i in 1..6) { Start-Sleep 5; $p.Refresh(); "$($i*5)s responding=$($p.Responding) ws=$([math]::Round($p.WorkingSet64/1MB))MB" }
(Get-FileHash 'E:\Maltese2\maltese-assistant.exe').Hash -eq (Get-FileHash 'E:\Maltese\src-tauri\target\release\maltese-assistant.exe').Hash
```

- [ ] exe 哈希与构建产物一致
- [ ] `Responding=True` 且稳定 30 秒以上
- [ ] 主宠窗口 `IsWindowVisible=True`（截图能看到狗在屏幕边缘）
- [ ] `E:\Maltese2\resources\assets\pets` 文件数与 `E:\Maltese\assets\pets` 一致
- [ ] 数据目录仍在 `E:\Maltese2\data`（升级不换数据目录）

---

## 7. 回滚

```powershell
Get-Process -Name '*maltese*' | Stop-Process -Force
Copy-Item 'E:\Maltese2\maltese-assistant.exe.bak-<时间戳>' 'E:\Maltese2\maltese-assistant.exe' -Force
```

数据如需回滚：`E:\Maltese2-data-backup-<时间戳>`（打包前备份的配置部分，不含 `video-browsers*` 缓存）。

---

## 8. 发版（默认不做，仅列流程）

> 2.1.0 起：**先做第 0 步**，在 `Maltese总群` 同步版本、目标提交、改动范围、产物与校验结论、回滚方式；
> 群里没有这条同步，不 push、不打 tag、不发 Release。

0. 发版前群同步（见 [release-checklist.md](release-checklist.md) 第 11 项）。
1. 版本号五处 + `README` 徽章 + `docs\releases\vX.Y.Z.md`。
2. 只 `git add` 这些文件（`docs\{architecture,plugins*,video-plugin-usage}.md`、`scripts\{build-pet-manifest,verify-architecture,verify-parity}.mjs` 是长期残留，等 owner 决定，不顺手提交）。
3. `git tag -a vX.Y.Z -m "Maltese X.Y.Z"`，push 分支 + `HEAD:main` + tag。
4. GitHub Release：本机没有 `gh`，用 REST API（token 可从 Windows 凭据管理器 `git:https://github.com` 读取），上传 10 个资产：setup exe / sig / latest.json / 便携 zip / 便携 exe / 4 个插件 zip / `SHA256SUMS-vX.Y.Z.txt`。
5. `make_latest: true`，校验 `/releases/latest` 返回新版本。

---

## 9. 常见坑速查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `pnpm` 找不到 | 11-20 事故后不在 PATH | 用 `E:\node.js\pnpm.cmd` |
| `node -v` 是 v22 | 沙箱 node | 显式 `E:\node.js\node.exe` |
| `A public key ... no private key` | 只设了 `_KEY_PATH` | 改设 `_KEY`（内容） |
| `incorrect updater private key password` | 把 `password.txt` 当 DPAPI | 它是 64 位 hex 明文口令 |
| 便携 zip 里没有表情包 | `target\release\resources` 是空壳 | 从 `assets\pets` 复制 |
| 双击后无窗口、进程不响应 | 残留 WebView2 子进程锁 EBWebView | 杀 `com.maolouis.maltese` 的 msedgewebview2 |
| `Get-Content instance.lock` 被锁 | 正常现象，说明有实例在跑 | 先停进程 |
| 未签名告警 | 无代码签名证书 | 只能接受，Defender 扫描必须过 |
| 两次构建哈希不同 | NSIS 内嵌时间戳 | 正常，别拿哈希当版本指纹 |
