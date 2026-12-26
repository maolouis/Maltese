# 交付前检查项

发布前必须逐项过一遍，自动化检查脚本是最后一道闸门：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/verify-release-artifacts.ps1 `
  release\vX.Y.Z\Maltese-X.Y.Z-x64-setup.exe `
  release\vX.Y.Z\Maltese-assistant.exe
```

脚本会输出每件产物的大小、SHA-256、Authenticode 签名状态，并调用 Windows Defender
（`MpCmdRun.exe`）扫描；**检出威胁或扫描没能完成时退出码为 1**，发布流程应当中止。

## 清单

1. **版本一致**：`package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json` 三处相同。
2. **构建通过**：`tsc --noEmit`、`vite build`、`cargo check` 全部通过。
3. **文档同步**：README / `docs/` / `docs/releases/vX.Y.Z.md` 与本次改动一致。
4. **产物检查**：跑上面的脚本，确认「未发现威胁」；未签名会告警，要明确知道风险。
5. **签名**：有代码签名证书时必须签 exe 和安装包（`signtool sign /fd sha256 ...`）；
   没有证书时，发布说明里注明未签名，并提醒用户 SmartScreen 可能拦截。
6. **哈希与附件**：`SHA256SUMS-vX.Y.Z.txt` 与实际附件一致；GitHub Release 附件齐全
   （安装包、`.sig`、`latest.json`、便携 exe、zip、校验和）。
7. **更新链路**：`https://github.com/maolouis/Maltese/releases/latest/download/latest.json`
   返回新版本号，且安装包 URL 指向本次发布。
8. **环境自检**（2026-11-20 依赖事故后新增，见
   [dev-environment-rules.md](dev-environment-rules.md)）：发版前实测并记录

   ```powershell
   node -v                                         # 期望 v26.x
   pnpm -v                                         # 期望 12.x；缺失说明 shim 丢了，按规则第 6 节恢复
   Test-Path E:\Maltese\node_modules\typescript    # 必须 True
   Test-Path E:\Maltese\pnpm-lock.yaml             # 必须 True
   ```

   任一项不符就**停止发版**：先报告，不要用「删 `node_modules` 重装」或 npm 回退来自行修复。

9. **legacy 迁移开关保持关闭**（2026-12-03 阶段 C `c8efdb1` 后新增）：构建、打包、发布前必须确认
   `MALTESE_LEGACY_MIGRATION` 未设为 `1`（默认关闭；`1` / `true` / `TRUE` 都会打开）。

   ```powershell
   [Environment]::GetEnvironmentVariable('MALTESE_LEGACY_MIGRATION','Process')   # 期望：空
   Select-String -Path scripts\*.ps1, scripts\*.mjs, package.json `
     -Pattern 'MALTESE_LEGACY_MIGRATION\s*[=:]\s*"?\s*(1|true)\b'                # 期望：无命中
   ```

   任一项命中就**停止构建与发布**。该开关为 `1` 时 `app_state_store.rs:842-860` 会绕过
   capability / adoption 闭锁，只用于本地回滚或排障，不得进入构建、打包或发布环境；
   发布说明必须写明这条风险边界。

10. **发布 exe 私有路径扫描**（T-33 新增）：对便携 exe 同时扫描 ASCII/UTF-8 与 UTF-16LE，

    ```powershell
    node scripts/verify-release-binary.mjs release\vX.Y.Z\Maltese-assistant.exe
    ```

    必须 0 阻塞命中（`F:\Strata`、`C:\Users\<当前用户名>`、桌面快捷方式绝对路径）。
    唯一例外：`src-tauri/src/agent_tools.rs` 的 `redact_user_home()` 脱敏常量，只有 `C:\Users\`
    完整落在编译后相邻片段 `<user>C:\Users\C:/Users/` 内才豁免（打印「豁免 1 处已知脱敏常量」）；
    孤立 `C:\Users\`、真实用户路径与其它黑名单照旧拦截。
    命中说明构建没有走 `scripts/build-windows.mjs` 的 `--remap-path-prefix` 处理，
    **禁止发布**，用一键脚本重新构建后再扫。

11. **2.1.0 起发版前先在群里同步**（2026-12-04 主人指令）：正式 push / tag / 打 GitHub Release 之前，
    必须先在 `Maltese总群` 发一条发版同步，至少包含：
    - 版本号与目标提交（commit / 分支）
    - 本版改动范围与已知风险
    - 产物清单（setup exe / sig / latest.json / 便携 zip / 便携 exe；官方插件已随包预置在 `plugins/` 内，无独立插件 zip）与 SHA-256
    - `tsc`、`cargo check`、单测/冒烟、Defender 扫描与私有路径扫描结论
    - 回滚方式

    群里没有这条同步，或同步后仍有未闭环的反对意见，**不得发版**。

12. **构建缓存清理**（2026-12-04 主人指令）：本次构建/打包完成后清理 `E:\temp` 下的
    `*-target`、`*-tmp` 与仓库 `src-tauri/target/debug`，保留 `release/` 产物与 git worktree；
    清理日志落 `.tmp-build/clean-<timestamp>.log`，并在发版同步里附上清理前后剩余空间。
    **不要用 `F:\temp`**（F 盘空间不足）。

13. **updater 签名链路门禁**（T-47 / Item #137 新增）：构建后必须跑

    ```powershell
    node scripts/verify-updater-signature.mjs --require-manifest
    ```

    要求全部满足，任一不符**停止发版**：

    - 公钥 fingerprint 为现役 `DC178057E83D11F9`，注释头与 key id 一致；
    - 安装包 `.sig` 验签 true、单字节篡改后 false；
    - `.sig` 第 3/4 行的 trusted comment 与 64 字节全局签名必须通过覆盖校验
      （`minisign-verify` 会验它，篡改 comment 或 global signature 直接判失败）；
    - 便携 exe 二进制里含真实公钥特征串（空公钥发版的 2.0.8–2.0.10 就是在这里被拦住）；
    - `latest.json` 的 `windows-x86_64` 与 `windows-x86_64-nsis` 签名与 `.sig` 逐字符一致，
      URL 为 HTTPS 且指向 `Maltese-<ver>-x64-setup.exe`；
    - 构建必须带 `--config src-tauri/tauri.release.conf.json`，且该覆盖层没有
      `dangerousInsecureTransportProtocol`。

    另外确认 `https://github.com/maolouis/Maltese/releases/latest/download/latest.json` 发布后返回 200；
    2.0.8–2.0.10 需手动桥接一次，对外说明见 `local-build-deploy-sop.md` 第 8.2 节。

14. **插件发版范围与随包预置**（Item #138 + T-71 hotfix）：官方预置改为随包 Preset 预置分发，
    **GitHub Release 资产里不应再出现任何插件 zip**（出现 `billiards.zip`、`hello-world.zip`、`sticker-pack.zip` 或任何插件 zip 都是错）。
    `billiards` 与 `hello-world`（以及退役的 `relationship`）**不进入预置输出、不跟随预置上线**：源码保留在 `examples/plugins/`，
    但 `pack-plugins.ps1` 固定只准备 5 个预置目录（`video-automation` / `relation` / `orca-monitor` / `douyin-open-cli` / `sticker-pack`）
    和 `preset-baseline.json`，传入旧参数 `-IncludeExcluded` 会直接报错退出。
    逐项核对：
    - NSIS 安装包内预置目录：由 `tauri.conf.json` `bundle.resources` 释放到 `<安装目录>/plugins/<id>/`，且 `<安装目录>/plugins/preset-baseline.json` 存在、不含 `billiards`/`hello-world`/`relationship` 子目录；
    - 便携 zip（`maltese-assistant-v<ver>-win64.zip`）内预置目录：`resources/plugins/` 下有且仅有 5 个预置目录 + `preset-baseline.json`，无任何 `.zip`（`release.mjs` 压缩前已自动跑 `pack-plugins.ps1 -OutputDir <stage>/resources/plugins -SkipRepoBaseline` 并断言，手动核验仍必做）；
    - 哈希基线一致性：`examples/preset-baseline/preset-baseline.json` 与当前 `examples/plugins/<id>` 内容一致（换行符 LF；若改了预置源文件须重跑 `pack-plugins.ps1` 同步基线后再构建）。

## 关于误报与 SmartScreen

未签名的 NSIS 安装包 + 新哈希 + 自带更新器，容易被 Defender / SmartScreen 或第三方杀软
按启发式判成风险。遇到拦截时先分清是哪一类：

- **「Windows 已保护你的电脑」/「发布者未知」**：SmartScreen 对未签名新文件的提醒，不是病毒。
  点「更多信息 → 仍要运行」即可；或者用 `scripts/install-latest.ps1`（PowerShell 下载不带
  Mark of the Web，不会触发提示，也会先结束旧实例再安装）。根本解决办法是代码签名。
- **Defender 弹出具体威胁名（如 Trojan:Win32/Wacatac）**：走误报流程，先本机复核。

处理步骤：

1. 先用本机 Defender 复核（上面的脚本），确认不是真的被感染。
2. 把文件哈希、下载地址、项目说明提交到
   <https://www.microsoft.com/en-us/wdsi/filesubmission> 申请误报复核（开发者可以同时提交
   文件申请 SmartScreen 信誉）。
3. 同时提供 zip 便携版和 `install-latest.ps1` 作为替代下载方式。
4. 根本解决办法是购买代码签名证书（OV/EV），长期能显著降低拦截率；**自签名证书无效**，
   Windows 不信任，SmartScreen 照样拦。
5. 可选渠道：提交 winget（`winget-pkgs`）或维护 Scoop bucket，包管理器下载同样不带标记。

- [ ] **JS/Rust Tauri 版本一致性**：
pm ls @tauri-apps/api @tauri-apps/plugin-opener @tauri-apps/plugin-updater
      与 cargo tree -p maltese-assistant | grep tauri（或 Cargo.lock）对齐；package.json 的
      @tauri-apps/* 必须用精确版本（2.11.1 / 2.5.4 / 2.12.0），禁止 ^2——2.0.4 曾因
      ^2 重新解析到 2.12.5/2.7.3 与 Rust 2.11.5/2.5.4 不匹配导致 	auri build 失败。
