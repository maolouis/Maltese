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
| 构建缓存 | `E:\temp\maltese-*-target` / `E:\temp\maltese-*-tmp` | **不要用 `F:\temp`**：F 盘空间不足（2026-12 起） |

> ⚠️ `password.txt` 用 `ConvertTo-SecureString` 去解必然报 `cryptographic operation` 错误——它本来就不是 DPAPI blob。
> 直接把它当字符串当口令用即可（`Get-Content ... -Raw` 后 `.Trim()`）。
> 只有 `*.dpapi` 文件才是 `ConvertTo-SecureString` 密文。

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

### 3.1 覆盖层配置（强制）

发布/带签名的构建**必须**先用脚本生成覆盖层，不要手写、也不要跳过：

```powershell
node scripts\prepare-release-config.mjs            # 写 src-tauri\tauri.release.conf.json
node scripts\prepare-release-config.mjs --check    # 校验：公钥 + createUpdaterArtifacts，且无危险开关
```

- 公钥来源优先级：`TAURI_UPDATER_PUBKEY` → `%USERPROFILE%\.tauri\maltese\release.json` →
  默认密钥目录（`updater.key.pub` + `updater.key` + `password.txt`）。找不到就**直接失败**，
  不会写出空公钥的覆盖层（2.0.8–2.0.10 就是这么断链的）。
- 显式传入的公钥若与本机 `updater.key.pub` 不一致，脚本拒绝写覆盖层：公钥与签名私钥必须同一条链。
- 覆盖层内容（`src-tauri\tauri.release.conf.json`，**被 .gitignore 忽略**）：

```json
{
  "plugins": { "updater": { "pubkey": "<updater.key.pub 的整段 base64>" } },
  "bundle": { "createUpdaterArtifacts": true }
}
```

- `pubkey` 必须与 `~\.tauri\maltese\updater.key.pub` 完全一致；换过密钥对会让老客户端拒绝更新。
- 端点默认继承 `tauri.conf.json` 的三个 HTTPS 地址。**生产构建严禁 `dangerousInsecureTransportProtocol`**；
  只有本地 HTTP mock 测试才允许 `--allow-insecure-transport`（`--check` 会拦下带该开关的覆盖层）。

### 3.2 构建命令

```powershell
cd E:\Maltese
$env:TEMP='E:\temp\maltese-xxx-tmp'; $env:TMP=$env:TEMP
$env:CARGO_TARGET_DIR='E:\temp\maltese-xxx-target'      # 构建缓存出仓库、别用 F 盘
$env:PATH="E:\node.js;$env:PATH"                        # beforeBuildCommand 会调 pnpm build
node scripts\prepare-release-config.mjs
node node_modules\@tauri-apps\cli\tauri.js build --ci --config src-tauri\tauri.release.conf.json --bundles nsis
```

要点：
- **必须带 `--config src-tauri\tauri.release.conf.json`**；漏掉它就等于空公钥 + 不签名，等于 2.0.8–2.0.10 的回归。
- 私钥走 `TAURI_SIGNING_PRIVATE_KEY`（**文件内容**，不是路径）与 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。
  `pnpm release` / `prepare-release-config.mjs` 会自动从本机密钥目录读出内容并只放在进程内存里，不要手打、不要回显。
- 产物（`CARGO_TARGET_DIR` 生效时在 `<CARGO_TARGET_DIR>\release\...`）：
  - `release\maltese-assistant.exe`（约 32 MB）
  - `bundle\nsis\Maltese_<ver>_x64-setup.exe`（约 51 MiB）
  - 同目录 `Maltese_<ver>_x64-setup.exe.sig`
- 重新打包**不是比特级可复现**（NSIS 内嵌时间戳），同一份源码两次构建 SHA-256 会不同；比对版本请以「源码 + 版本号」为准。

### 3.3 签名门禁（强制）

```powershell
node scripts\verify-updater-signature.mjs                                # 安装包 + exe 内嵌公钥
node scripts\verify-updater-signature.mjs --require-manifest              # 再校验 latest.json
```

它用 Node 内置 `crypto`（Ed25519 + BLAKE2b-512 预哈希）做 minisign 验签，检查：
公钥 fingerprint 与注释头、exe 里含真实公钥特征串、`.sig` 对安装包验签为 true 且单字节篡改后为 false、
`latest.json` 两个平台签名与 `.sig` 逐字符一致、URL 为 HTTPS 且文件名匹配。任一不符退出码 1，
**构建流程必须中止**，不要继续上传。`pnpm release` 已把这一步串在构建后与出清单后。

---

## 4. 组装本地发布目录

### 4.1 一键（推荐）

```powershell
cd E:\Maltese
$env:PATH="E:\node.js;$env:PATH"
$env:TEMP='E:\temp\maltese-xxx-tmp'; $env:TMP=$env:TEMP
$env:CARGO_TARGET_DIR='E:\temp\maltese-xxx-target'
node scripts\release.mjs --dry-run --output-dir E:\temp\maltese-xxx-dist-check
```

`--dry-run` 会完整跑：版本一致性 → 覆盖层生成与校验 → 带 `--config` 的签名构建 → 签名门禁 →
`latest.json`（并校验）→ 便携 exe / 便携 zip（从 `assets\pets` 打包素材，并放入 `resources/plugins` 官方预置）→
`SHA256SUMS-v<ver>.txt` → Defender 扫描 → 再跑一次带清单的门禁。**只有上传被跳过**，
所以本地就能验完整链路。`--output-dir` 把整组资产复制到指定目录，产物不落在仓库里。

上传资产固定为：`Maltese-<ver>-x64-setup.exe` + `.sig`、`latest.json`、
`maltese-assistant-v<ver>-win64.zip`、`Maltese-assistant.exe`、
`SHA256SUMS-v<ver>.txt`（**不再上传任何插件 zip**，官方插件随包预置在 `plugins/` 目录内）。

**插件发版范围（Item #138）与随包预置（T-71 hotfix）**：官方插件统一走随包 Preset 预置，共 5 个：
`video-automation` / `relation` / `orca-monitor` / `douyin-open-cli` / `sticker-pack`（拓展表情包）。
`billiards` 与 `hello-world` 不进入预置（源码仍留在 `examples/plugins/`），退役的 `relationship` 也不进预置。
`pack-plugins.ps1` 只输出预置展开目录与 `preset-baseline.json`，不产出 zip；传 `-IncludeExcluded` 会直接报错退出。
`release.mjs` 在打便携 zip 前自动把 5 个预置放进 `resources/plugins/` 并在压缩后核对无排除项、无 `.zip`（残留即 fail-closed 中止）。

### 4.2 手工兜底

```powershell
cd E:\Maltese
$ver='2.0.6'; $out="release\v$ver"; New-Item -ItemType Directory -Force $out | Out-Null
$nsis="$env:CARGO_TARGET_DIR\release\bundle\nsis"   # 未设 CARGO_TARGET_DIR 时是 src-tauri\target\release\bundle\nsis
Copy-Item "$nsis\Maltese-$ver-x64-setup.exe","$nsis\Maltese-$ver-x64-setup.exe.sig" -Destination $out -Force
Copy-Item "$env:CARGO_TARGET_DIR\release\maltese-assistant.exe" -Destination "$out\Maltese-assistant.exe" -Force
node scripts\make-latest-json.mjs --notes-file docs\releases\v2.0.6.md
Copy-Item "$nsis\latest.json" -Destination $out -Force
```

`make-latest-json.mjs` 自己也会验签与校验清单，失败不会留下 `latest.json`。

便携 zip（`maltese-assistant-v2.0.6-win64.zip`）：

```powershell
$stage='.tmp-build\portable'; Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory $stage | Out-Null
Copy-Item 'src-tauri\target\release\maltese-assistant.exe' "$stage\Maltese-assistant.exe"
robocopy assets\pets "$stage\resources\assets\pets" /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
# T-71：手工打便携 zip 也必须放入 5 个预置目录与 preset-baseline.json（不碰仓库基线）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\pack-plugins.ps1 -OutputDir "$stage\resources\plugins" -SkipRepoBaseline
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

# 3) 覆盖 exe、素材与「预置插件目录」（T-71 必须同步预置目录与 preset-baseline.json，否则只有新 exe 找不到预置！）
Copy-Item 'E:\Maltese\src-tauri\target\release\maltese-assistant.exe' 'E:\Maltese2\maltese-assistant.exe' -Force
robocopy 'E:\Maltese\assets\pets' 'E:\Maltese2\resources\assets\pets' /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
powershell -NoProfile -ExecutionPolicy Bypass -File 'E:\Maltese\scripts\pack-plugins.ps1' -OutputDir 'E:\Maltese2\resources\plugins' -SkipRepoBaseline

# 4) 清运行态残留（只清 instance.lock，绝不删 data\plugins 或 plugin-data——旧官方目录会由新 exe 首次启动自动无损迁移到 .migrated-backup）
Remove-Item 'E:\Maltese2\data\instance.lock' -Force -ErrorAction SilentlyContinue
```

> **T-71 替换 exe 升级预置说明**：宿主 `preset_plugins_root` 优先识别 `<exe所在目录>/resources/plugins`
> （必须含 `preset-baseline.json` 与至少一个预置子目录，才会与旧散装 `plugins` 区分）；若使用 NSIS 安装包，则预置直接释放到
> `<安装目录>/plugins/`（两种布局都会被自动解析，`resources/plugins` 优先于平铺 `plugins`）。
> 上面第 3 步用 `pack-plugins.ps1 -SkipRepoBaseline` 只刷新目标安装目录的 `resources\plugins`，**不会触碰 `E:\Maltese2\data`**。
> 首次启动时旧 `data\plugins` 下未登记的官方旧目录会被自动移到 `data\plugins\.migrated-backup\<id>-<时间戳>\`（原文件与自定义内容无损保留，
> `installed.json` 原子更新、`plugin-audit` 记 `migrate` 事件），`plugin-data` 完全不动；`billiards` 旧目录也会备份但原生台球窗口仍可用。
> **本次 T-71 hotfix 开发未对 `E:\Maltese2` 做任何写入**，是否切换正式实例由老板/QA 在验收后决定；验收请先用隔离数据根（`MALTESE_DATA_DIR` 指向 `data` 副本）测试。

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
# 2026-12 起一律放 E:\temp：F 盘空间不足，禁止再用 F:\temp
$dirs = @('E:\temp\maltese-xxx-target','E:\temp\maltese-xxx-tmp')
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

## 8. 密钥离线备份与 2.0.11 手动桥接（发布前必读）

### 8.1 密钥离线加密备份

现役密钥只有一份，位于 `%USERPROFILE%\.tauri\maltese\`：`updater.key`（私钥）、
`updater.key.pub`（公钥）、`password.txt`（64 位 hex 明文口令）。私钥丢失等于所有 OTA 永久断链，
只能换钥 + 全体手动升级，所以**每次换机 / 换 Windows 用户 / 重装系统前都要做一次离线加密备份**。

要求（任何一步都不得把密钥或口令原文贴到聊天、文档、日志或 Git）：

1. 只在发布机上操作，复制进加密容器（BitLocker 分区 / 7z AES-256 / 密码管理器附件）；
   容器口令与 `password.txt` **分开保管**（不同介质或不同人）。
2. 备份前后只核对元数据，不读内容：

   ```powershell
   $k = "$env:USERPROFILE\.tauri\maltese"
   Get-ChildItem $k | Select-Object Name, Length
   (Get-Content "$k\updater.key.pub" -Raw).Trim().Length   # 只取长度，不回显内容
   ```

   期望：`updater.key` 348 B、`updater.key.pub` 152 B、`password.txt` 64 B。
3. 备份后记录**容器文件的 SHA-256**（哈希不是密钥），写进发布记录，便于确认备份没有被换过。
4. 恢复演练：在隔离机器上用备份的私钥 + 口令签一个任意小文件，用 `.pub` 验签为 true 即备份可用；
   演练产物立即删除。
5. 禁止把备份放进仓库、`release/`、OneDrive 同步目录或任何会被 Git 索引的位置。

### 8.2 2.0.11 手动桥接

2.0.8–2.0.10 客户端构建时 `plugins.updater.pubkey` 是空串，`updater_configured()` 为 false，
启动后根本不发起更新检查，**应用内自动升级在已发客户端上不可能成立**，也无法远程补公钥。
2.0.11 是恢复点：它带正确公钥与 `.sig` / `latest.json`，发布后：

- 2.0.8–2.0.10 用户：手动跑一次 `scripts\install-latest.ps1`（或从 Release 页装一次安装包 / 解压便携 zip 覆盖），完成桥接；
  脚本对 `latest.json` 的下载地址强制 HTTPS + 受信任域名，校验和缺失或对不上会直接报错，
  180 秒超时的便携包回退也会重新下载并校验；只有极早期没有校验和的版本才需要显式 `-AllowUnverified`；
  脚本是单文件自包含的，README 的 `irm .../install-latest.ps1 | iex` 一键命令不依赖同目录文件
  （`-LoadOnly` 只给单测加载纯校验函数用，不要写进对外说明）；
- 2.0.11 及以后：应用内自动更新恢复；
- ≤2.0.7 用户：本来就有公钥，`latest.json` 上线后可直接 OTA 到 2.0.11。

对外说明只写「本次恢复应用内自动更新，2.0.8–2.0.10 需手动升级一次」；2.0.11 的功能描述保持
「关系插件内测」，不展开其它改动。

---

## 9. 发版（默认不做，仅列流程）

> 2.1.0 起：**先做第 0 步**，在 `Maltese总群` 同步版本、目标提交、改动范围、产物与校验结论、回滚方式；
> 群里没有这条同步，不 push、不打 tag、不发 Release。

0. 发版前群同步（见 [release-checklist.md](release-checklist.md) 第 11 项）。
1. 版本号五处 + `README` 徽章 + `docs\releases\vX.Y.Z.md`。
2. 只 `git add` 这些文件（`docs\{architecture,plugins*,video-plugin-usage}.md`、`scripts\{build-pet-manifest,verify-architecture,verify-parity}.mjs` 是长期残留，等 owner 决定，不顺手提交）。
3. `git tag -a vX.Y.Z -m "Maltese X.Y.Z"`，push 分支 + `HEAD:main` + tag。
4. GitHub Release：`pnpm release` 已串好「构建 → 签名 → 校验 → 出 `latest.json` → 上传 → 逐件核对 digest → 转正」，
   资产为 setup exe / `.sig` / `latest.json` / 便携 zip / 便携 exe / `SHA256SUMS-vX.Y.Z.txt`（无插件 zip，预置随安装包与便携 zip 自带）；
   需要手工补传时先建 draft，核对 `size` / `digest` 与本地一致再公开。
5. `make_latest: true`，校验 `/releases/latest` 返回新版本，并 `HEAD .../releases/latest/download/latest.json` 为 200。

---

## 10. 常见坑速查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `pnpm` 找不到 | 11-20 事故后不在 PATH | 用 `E:\node.js\pnpm.cmd` |
| `node -v` 是 v22 | 沙箱 node | 显式 `E:\node.js\node.exe` |
| `A public key ... no private key` | 只设了 `_KEY_PATH` | 改设 `_KEY`（内容） |
| `incorrect updater private key password` | 把 `password.txt` 当 DPAPI | 它是 64 位 hex 明文口令 |
| 构建后没有 `.sig` | 漏了 `--config src-tauri\tauri.release.conf.json`，或没设签名环境 | 走 `prepare-release-config.mjs` + 签名环境重来，**不要**继续出清单 |
| `verify-updater-signature` 报 exe 不含公钥 | 覆盖层没生效（空 `pubkey` 编进二进制） | 重新生成覆盖层再构建；这是 2.0.8–2.0.10 的断链原因 |
| `latest.json` 404 | 该版本没上传 `latest.json` | 本次发版必须把 `latest.json` 挂到 latest Release |
| 便携 zip 里没有表情包 | `target\release\resources` 是空壳 | 从 `assets\pets` 复制（`release.mjs` 已自动处理） |
| 双击后无窗口、进程不响应 | 残留 WebView2 子进程锁 EBWebView | 杀 `com.maolouis.maltese` 的 msedgewebview2 |
| `Get-Content instance.lock` 被锁 | 正常现象，说明有实例在跑 | 先停进程 |
| 未签名告警 | 无代码签名证书 | 只能接受，Defender 扫描必须过 |
| 两次构建哈希不同 | NSIS 内嵌时间戳 | 正常，别拿哈希当版本指纹 |
