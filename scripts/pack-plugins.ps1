# 准备随应用分发的「官方预置插件目录」与发行完整性基线（preset-baseline.json），不再产出供用户手装的官方 zip。
# 用法：powershell -File scripts/pack-plugins.ps1 [-OutputDir <预置根目录>] [-Exclude id1,id2] [-SkipRepoBaseline]
#   - 默认输出到仓库 dist-plugins\（可用作检查或手工部署源）；
#   - NSIS 安装包由 src-tauri/tauri.conf.json 的 bundle.resources 直接把 examples/plugins/<id> 与
#     examples/preset-baseline/preset-baseline.json 解到 <安装目录>/plugins/；
#   - 便携包 / 本地替换 exe 升级（SOP）：运行
#       powershell -File scripts/pack-plugins.ps1 -OutputDir "<安装目录>\resources\plugins" -SkipRepoBaseline
#     宿主 preset_plugins_root 会优先识别 <安装目录>\resources\plugins（必须含 preset-baseline.json）。
# Item #138：billiards、hello-world 永不进入预置输出；relationship 为已退役旧 ID，同样不进入预置。
# 官方 host 插件的界面由宿主 src/plugins/ 渲染，本地手装走 Local 信任会被 host_ui_reserved / reserved_plugin_id 拒绝，
# 因此严禁把官方预置包再打成 zip 让用户安装。
param(
    [string]$OutputDir = "dist-plugins",
    [string[]]$Exclude = @(),
    [switch]$SkipRepoBaseline,
    # 仅保留参数名以给出明确报错，防止旧脚本误调用后以为打全量 zip。
    [switch]$IncludeExcluded
)

$ErrorActionPreference = "Stop"
if ($IncludeExcluded) {
    throw "-IncludeExcluded 已退役：官方插件统一走随包 Preset 预置；billiards / hello-world / relationship 不进入预置（Item #138）。"
}

$repo = Split-Path -Parent $PSScriptRoot
$sourceRoot = Join-Path $repo "examples\plugins"
$out = $OutputDir
if (-not [System.IO.Path]::IsPathRooted($out)) {
    $out = Join-Path $repo $out
}
$out = [System.IO.Path]::GetFullPath($out)

# 安全护栏：绝不把输出或清理动作指向数据根、插件运行数据目录、依赖目录或磁盘根目录。
$normalizedOut = $out.TrimEnd('\', '/')
$pathRoot = [System.IO.Path]::GetPathRoot($normalizedOut).TrimEnd('\', '/')
$segments = $normalizedOut -split '[\\/]'
if ($normalizedOut -eq $pathRoot) {
    throw "安全保护：拒绝把磁盘根目录作为预置输出目录：$out"
}
foreach ($seg in $segments) {
    if ($seg -in @("node_modules", ".git", "data")) {
        throw "安全保护：预置输出目录路径包含受保护目录名 '$seg'，拒绝写入：$out"
    }
}
if ($out.StartsWith("E:\Maltese2", [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "安全保护：禁止向正式版安装目录 E:\Maltese2 自动写入；请复制目录到隔离目录操作，或在离线维护窗口人工执行。"
}

$PRESET_PLUGIN_IDS = @("video-automation", "relation", "orca-monitor", "douyin-open-cli", "sticker-pack", "douyin-minigames")
$RETIRED_OR_EXCLUDED_IDS = @("billiards", "hello-world", "relationship")
$KNOWN_LEGACY_ZIPS = @(
    "billiards.zip", "douyin-open-cli.zip", "hello-world.zip", "orca-monitor.zip",
    "relation.zip", "relationship.zip", "sticker-pack.zip", "video-automation.zip"
)
$V2_ALLOWED_CAPABILITIES = @("process", "ui.html", "stickerPack")
$PRESET_TEXT_EXTENSIONS = @(
    ".json", ".md", ".txt", ".js", ".mjs", ".cjs", ".ts", ".py",
    ".html", ".htm", ".css", ".svg", ".toml", ".yaml", ".yml"
)

function Get-Sha256Hex([byte[]]$Bytes) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        return ([System.BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace("-", "").ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

# 与 src-tauri/src/plugin_package.rs 的 compute_tree_sha256 逐字节一致：
# 相对路径用 '/'，按 Ordinal（Rust UTF-8 字节序）排序，跳过任一路径段以 .maltese- 开头的文件，
# 对每项写入 "<rel>\0<len>\0<sha256hex>"，最后对整体做 SHA-256。
function Get-PresetTreeSha256([string]$Root) {
    $rootFull = [System.IO.Path]::GetFullPath($Root).TrimEnd('\', '/')
    $items = New-Object System.Collections.Generic.List[object]
    $stack = New-Object System.Collections.Generic.Stack[string]
    $stack.Push($rootFull)
    while ($stack.Count -gt 0) {
        $current = $stack.Pop()
        foreach ($child in [System.IO.Directory]::GetFileSystemEntries($current)) {
            $attr = [System.IO.File]::GetAttributes($child)
            if (($attr -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "预置目录中不允许存在符号链接或重解析点：$child"
            }
            if (($attr -band [System.IO.FileAttributes]::Directory) -ne 0) {
                $stack.Push($child)
            } else {
                $rel = $child.Substring($rootFull.Length).TrimStart('\', '/').Replace('\', '/')
                $hidden = $false
                foreach ($seg in $rel.Split('/')) {
                    if ($seg.StartsWith(".maltese-")) { $hidden = $true; break }
                }
                if (-not $hidden) {
                    $items.Add([pscustomobject]@{ Rel = $rel; Full = $child })
                }
            }
        }
    }
    $ordered = $items | Sort-Object -Property Rel -CaseSensitive
    # 对含大小写混合路径时用 StringComparer.Ordinal 再排一次，确保与 Rust 字符串排序完全一致。
    $rels = @($items | ForEach-Object { $_.Rel })
    [System.Array]::Sort($rels, [System.StringComparer]::Ordinal)
    $byRel = @{}
    foreach ($item in $items) { $byRel[$item.Rel] = $item.Full }

    $ms = New-Object System.IO.MemoryStream
    try {
        foreach ($rel in $rels) {
            $full = $byRel[$rel]
            $bytes = [System.IO.File]::ReadAllBytes($full)
            $hex = Get-Sha256Hex $bytes
            $prefix = $rel + [char]0 + $bytes.Length.ToString([System.Globalization.CultureInfo]::InvariantCulture) + [char]0
            $prefixBytes = [System.Text.Encoding]::UTF8.GetBytes($prefix)
            $hexBytes = [System.Text.Encoding]::ASCII.GetBytes($hex)
            $ms.Write($prefixBytes, 0, $prefixBytes.Length)
            $ms.Write($hexBytes, 0, $hexBytes.Length)
        }
        return Get-Sha256Hex ($ms.ToArray())
    } finally {
        $ms.Dispose()
    }
}

function Assert-PresetLfLineEndings([string]$Dir) {
    $rootFull = [System.IO.Path]::GetFullPath($Dir).TrimEnd('\', '/')
    $stack = New-Object System.Collections.Generic.Stack[string]
    $stack.Push($rootFull)
    while ($stack.Count -gt 0) {
        $current = $stack.Pop()
        foreach ($child in [System.IO.Directory]::GetFileSystemEntries($current)) {
            $attr = [System.IO.File]::GetAttributes($child)
            if (($attr -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "预置目录中不允许存在符号链接或重解析点：$child"
            }
            if (($attr -band [System.IO.FileAttributes]::Directory) -ne 0) {
                $stack.Push($child)
            } else {
                $ext = [System.IO.Path]::GetExtension($child).ToLowerInvariant()
                if ($PRESET_TEXT_EXTENSIONS -contains $ext) {
                    $bytes = [System.IO.File]::ReadAllBytes($child)
                    for ($i = 0; $i -lt $bytes.Length - 1; $i++) {
                        if ($bytes[$i] -eq 0x0D -and $bytes[$i + 1] -eq 0x0A) {
                            throw "预置文本文件包含 CRLF，请先转为 LF 再打包（否则与 .gitattributes eol=lf 导出哈希不一致）：$child"
                        }
                    }
                }
            }
        }
    }
}

function Assert-PresetManifest([string]$Dir, [string]$ExpectedId) {
    $manifestPath = Join-Path $Dir "plugin.json"
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
        throw "缺少预置清单：$manifestPath"
    }
    $raw = [System.IO.File]::ReadAllText($manifestPath, [System.Text.Encoding]::UTF8)
    $manifest = $raw | ConvertFrom-Json
    if ($manifest.schemaVersion -ne 2) { throw "$ExpectedId plugin.json schemaVersion 必须为 2" }
    if ($manifest.id -ne $ExpectedId) { throw "$ExpectedId 目录与清单 id（$($manifest.id)）不一致" }
    if ([string]::IsNullOrWhiteSpace($manifest.name)) { throw "$ExpectedId 缺少 name" }
    if ([string]::IsNullOrWhiteSpace($manifest.version)) { throw "$ExpectedId 缺少 version" }
    if ([string]::IsNullOrWhiteSpace($manifest.license)) { throw "$ExpectedId 缺少非空 license" }
    if ($manifest.ui -ne "host") { throw "$ExpectedId 是宿主界面插件，ui 必须为 host" }
    $caps = @($manifest.capabilities)
    if (($caps | Select-Object -Unique).Count -ne $caps.Count) { throw "$ExpectedId capabilities 重复" }
    foreach ($cap in $caps) {
        if ($V2_ALLOWED_CAPABILITIES -notcontains $cap) { throw "$ExpectedId 使用了 v2 白名单外能力：$cap" }
    }
    if ($caps -contains "stickerPack") {
        if (($manifest.actions -and @($manifest.actions).Count -gt 0) -or ($caps -contains "process")) {
            throw "$ExpectedId 声明 stickerPack 时不得带 actions 或 process"
        }
    }
    return $manifest
}

function Remove-Visible([string]$Target) {
    if (-not (Test-Path -LiteralPath $Target)) { return }
    $item = Get-Item -LiteralPath $Target -Force
    if ($item.PSIsContainer) {
        $files = @(Get-ChildItem -LiteralPath $Target -Recurse -File -Force -ErrorAction SilentlyContinue)
        $bytes = ($files | Measure-Object -Property Length -Sum).Sum
        if ($null -eq $bytes) { $bytes = 0 }
        Write-Output ("清理预置输出旧内容（不影响 data）：{0}（{1} 个文件，{2} 字节）" -f $Target, $files.Count, $bytes)
        Remove-Item -LiteralPath $Target -Recurse -Force
    } else {
        Write-Output ("清理预置输出旧文件（不影响 data）：{0}（{1} 字节）" -f $Target, $item.Length)
        Remove-Item -LiteralPath $Target -Force
    }
}

function Build-BaselineJson([string]$BaseDir, [string[]]$Ids) {
    $sortedIds = @($Ids)
    [System.Array]::Sort($sortedIds, [System.StringComparer]::Ordinal)
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add('{')
    $lines.Add('  "version": 1,')
    $lines.Add('  "plugins": {')
    for ($i = 0; $i -lt $sortedIds.Count; $i++) {
        $id = $sortedIds[$i]
        $dir = Join-Path $BaseDir $id
        Assert-PresetLfLineEndings $dir
        $null = Assert-PresetManifest $dir $id
        $manifestSha = Get-Sha256Hex ([System.IO.File]::ReadAllBytes((Join-Path $dir "plugin.json")))
        $treeSha = Get-PresetTreeSha256 $dir
        $comma = if ($i -lt $sortedIds.Count - 1) { "," } else { "" }
        $lines.Add(('    "{0}": {{ "manifestSha256": "{1}", "treeSha256": "{2}" }}{3}' -f $id, $manifestSha, $treeSha, $comma))
    }
    $lines.Add('  }')
    $lines.Add('}')
    return ($lines -join "`n") + "`n"
}

function Write-Utf8NoBom([string]$Path, [string]$Content) {
    $dir = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

$skip = @($Exclude | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim().ToLowerInvariant() } | Where-Object { $_ })
foreach ($excluded in $skip) {
    if ($RETIRED_OR_EXCLUDED_IDS -contains $excluded) { continue }
    if ($PRESET_PLUGIN_IDS -notcontains $excluded) {
        Write-Warning "忽略未知预置排除项：$excluded（固定预置集合为 $($PRESET_PLUGIN_IDS -join ', ')）"
    }
}

New-Item -ItemType Directory -Force -Path $out | Out-Null

# 清理旧版本留下的官方手装 zip 与退役/排除目录（仅清理本脚本已知文件名，不碰其它文件）。
foreach ($zipName in $KNOWN_LEGACY_ZIPS) {
    Remove-Visible (Join-Path $out $zipName)
}
foreach ($retired in $RETIRED_OR_EXCLUDED_IDS) {
    Remove-Visible (Join-Path $out $retired)
}

foreach ($id in $PRESET_PLUGIN_IDS) {
    $targetDir = Join-Path $out $id
    Remove-Visible $targetDir
    if ($skip -contains $id) {
        Write-Output "按 -Exclude 排除预置插件：$id"
        continue
    }
    $srcDir = Join-Path $sourceRoot $id
    Assert-PresetLfLineEndings $srcDir
    Assert-PresetManifest $srcDir $id | Out-Null
    Copy-Item -LiteralPath $srcDir -Destination $targetDir -Recurse -Force
    Write-Output "已准备预置插件目录：$targetDir"
}

$selectedIds = @($PRESET_PLUGIN_IDS | Where-Object { $skip -notcontains $_ })
$stagedBaseline = Build-BaselineJson $out $selectedIds
Write-Utf8NoBom (Join-Path $out "preset-baseline.json") $stagedBaseline
Write-Output "已生成预置完整性基线：$(Join-Path $out 'preset-baseline.json')（$($selectedIds.Count) 个预置插件）"

if (-not $SkipRepoBaseline) {
    # 打包进应用的基线始终对应仓库完整 6 个预置源目录（不受本次 -Exclude 影响）。
    $baselineDir = Join-Path $repo "examples\preset-baseline"
    if (Test-Path -LiteralPath $baselineDir) {
        foreach ($extra in Get-ChildItem -LiteralPath $baselineDir -Force) {
            if ($extra.Name -ne "preset-baseline.json") {
                Remove-Visible $extra.FullName
            }
        }
    }
    $repoBaseline = Build-BaselineJson $sourceRoot $PRESET_PLUGIN_IDS
    $repoBaselinePath = Join-Path $baselineDir "preset-baseline.json"
    Write-Utf8NoBom $repoBaselinePath $repoBaseline
    Write-Output "已同步应用打包基线：$repoBaselinePath"

    # 校验本次 stage 的预置与仓库源逐字节一致（未被 -Exclude 排除的部分）。
    foreach ($id in $selectedIds) {
        $srcTree = Get-PresetTreeSha256 (Join-Path $sourceRoot $id)
        $dstTree = Get-PresetTreeSha256 (Join-Path $out $id)
        if ($srcTree -ne $dstTree) {
            throw "预置目录拷贝后哈希不一致：$id（src=$srcTree dst=$dstTree）"
        }
    }
}
