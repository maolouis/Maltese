# 用 PowerShell 直接安装最新版 Maltese。
#
# 为什么需要它：浏览器下载的文件会带上「来自其他计算机」标记（Mark of the Web），
# 未签名的新文件会被 Microsoft Defender SmartScreen 拦成「未知发布者」。
# PowerShell 的 Invoke-WebRequest 下载不会写这个标记，所以用脚本安装可以绕开提示。
#
# 升级路径（重要）：2.0.8–2.0.10 的客户端没有内嵌更新公钥，应用内自动更新不可用，
# 必须先手动跑一次 2.0.11（本脚本或安装包）做桥接；从 2.0.11 起恢复应用内自动更新，
# 之后无需再手动执行本脚本。
#
# 安全约定（fail-closed）：
#   - 只接受 HTTPS + 受信任发布源（github.com / objects.githubusercontent.com 等）；
#   - 版本号、资产名严格按 semver 校验，URL 里的文件名用 [Uri] 解析，拒绝路径分隔符与 ADS 冒号；
#   - 校验和缺失或全部候选文件都没有目标条目时直接报错，只有显式 -AllowUnverified 才跳过；
#   - 超时回退便携包也会重新下载并校验，绝不复用旧临时目录。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts\install-latest.ps1            # 下载并静默安装
#   powershell -ExecutionPolicy Bypass -File scripts\install-latest.ps1 -CheckOnly # 只下载校验，不安装
#   powershell -ExecutionPolicy Bypass -File scripts\install-latest.ps1 -Portable  # 下载便携版到桌面
#   powershell -ExecutionPolicy Bypass -File scripts\install-latest.ps1 -AllowUnverified  # 仅限极早期无校验和版本
#
# 单文件自包含（重要）：README 的门槛最低的一键命令是
#   irm https://raw.githubusercontent.com/maolouis/Maltese/release/scripts/install-latest.ps1 | iex
# Invoke-Expression 里没有 $PSScriptRoot，未克隆仓库的用户本机也没有同目录辅助文件，
# 所以所有常量与纯校验函数都内联在本文件里；新增校验请不要拆回外部 .ps1。

param(
  [switch]$CheckOnly,
  [switch]$Portable,
  [switch]$AllowUnverified,
  # 单测专用：只加载常量与纯校验函数，不联网、不安装。
  [switch]$LoadOnly
)

$script:ReleaseUrlHosts = @(
  "github.com",
  "api.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com"
)
$script:ReleaseVersionPattern = '^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$'
$script:ReleaseInstallerPattern = '^Maltese[_-](?<ver>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)[_-]x64-setup\.exe$'
$script:ReleaseSumsCandidates = @("SHA256SUMS-{0}.txt", "SHA256SUMS.txt")

# 只接受 HTTPS + 受信任发布源；返回 [Uri] 供调用方取文件名。
function Assert-ReleaseUrl {
  param(
    [Parameter(Mandatory)][AllowEmptyString()][string]$Url,
    [string]$Label = "下载地址"
  )
  $uri = $null
  if ([string]::IsNullOrWhiteSpace($Url) -or
      -not [System.Uri]::TryCreate($Url, [System.UriKind]::Absolute, [ref]$uri)) {
    throw "$Label 不是合法的绝对 URL：$Url"
  }
  if ($uri.Scheme -ne "https") { throw "$Label 必须使用 HTTPS：$Url" }
  $hostName = $uri.Host.ToLowerInvariant()
  if ($script:ReleaseUrlHosts -notcontains $hostName) {
    throw "$Label 的域名不在受信任范围（$($script:ReleaseUrlHosts -join '、')）：$hostName"
  }
  return $uri
}

# 从 URL 的最后一段取文件名，拒绝路径分隔符、空白与 NTFS ADS 冒号。
function Get-ReleaseAssetName {
  param([Parameter(Mandatory)][System.Uri]$Uri)
  $segments = @($Uri.Segments)
  if ($segments.Count -eq 0) { throw "URL 里没有文件名：$($Uri.AbsoluteUri)" }
  $name = [System.Uri]::UnescapeDataString($segments[-1])
  if ([string]::IsNullOrWhiteSpace($name)) { throw "URL 里没有文件名：$($Uri.AbsoluteUri)" }
  if ($name -in @(".", "..")) { throw "资产名非法：$name" }
  if ($name -match '[\\/:*?"<>|\s]') { throw "资产名含非法字符：$name" }
  return $name
}

# 版本号只允许 vX.Y.Z 或 vX.Y.Z-<prerelease>，避免把远程字段拼进 URL/路径。
function Assert-ReleaseVersion {
  param(
    [Parameter(Mandatory)][AllowEmptyString()][string]$Tag,
    [string]$Label = "版本号"
  )
  if ($Tag -notmatch $script:ReleaseVersionPattern) {
    throw "$Label 不是合法版本号：$Tag"
  }
  return $Tag
}

function Get-ReleaseInstallerMatch {
  param([Parameter(Mandatory)][AllowEmptyString()][string]$Name)
  return [regex]::Match($Name, $script:ReleaseInstallerPattern)
}

# 兼容 UTF-8 BOM 的校验和文件读取：按字节读再解码，BOM 单独剥掉，
# 避免 Windows PowerShell 5.1 在中文系统按 GBK 解读首行导致匹配失败。
function Read-SumsLines {
  param([Parameter(Mandatory)][string]$Path)
  $bytes = [System.IO.File]::ReadAllBytes($Path)
  $text = [System.Text.Encoding]::UTF8.GetString($bytes)
  $text = $text.TrimStart([char]0xFEFF)
  return @($text -split "`r?`n")
}

# 校验和行格式：`<64 hex>  <name>` 或 `<64 hex> *<name>`（二进制标记）。
function Select-Checksum {
  param(
    [Parameter(Mandatory)][AllowEmptyCollection()][AllowEmptyString()][string[]]$Lines,
    [Parameter(Mandatory)][string]$Name
  )
  foreach ($line in $Lines) {
    $match = [regex]::Match($line, '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$')
    if ($match.Success -and $match.Groups[2].Value -eq $Name) {
      return $match.Groups[1].Value.ToLowerInvariant()
    }
  }
  return $null
}

# 没有任何候选文件给出目标哈希时的策略：默认 fail-closed，
# 只有显式 -AllowUnverified 才允许跳过（返回 $false）。
function Assert-ChecksumAvailable {
  param(
    [AllowNull()][string]$Expected,
    [Parameter(Mandatory)][string]$Name,
    # 必填：漏传会让 -f 把 {0} 原样写进用户可见报错。
    [Parameter(Mandatory)][AllowEmptyString()][string]$Version,
    [switch]$AllowUnverified
  )
  if ($Expected) { return $true }
  if ($AllowUnverified) { return $false }
  $tried = @($script:ReleaseSumsCandidates | ForEach-Object {
    if ($Version) { $_ -f $Version } else { $_ -replace '\{0\}', '<version>' }
  })
  throw "找不到 $Name 的 SHA-256（已尝试 $($tried -join ' 与 ')）。拒绝在未校验的情况下继续；确需跳过请显式加 -AllowUnverified。"
}

function Assert-ChecksumMatches {
  param(
    [Parameter(Mandatory)][string]$Expected,
    [Parameter(Mandatory)][string]$Actual,
    [Parameter(Mandatory)][string]$Name
  )
  if ($Expected -ne $Actual) {
    throw "哈希不匹配，$Name 可能下载损坏或被替换：期望 $Expected，实际 $Actual"
  }
  return $true
}

# 单测钩子：只加载上面的常量与纯函数，后面的网络/安装流程一律不执行。
if ($LoadOnly) { return }

$ErrorActionPreference = "Stop"
$repo = "maolouis/Maltese"

$installerPattern = $script:ReleaseInstallerPattern
# 校验和文件同样有两代命名：带版本号（SHA256SUMS-v2.0.7.txt）与不带（SHA256SUMS.txt）。
$sumsCandidates = $script:ReleaseSumsCandidates

function Download([string]$url, [string]$path) {
  Assert-ReleaseUrl $url "下载地址" | Out-Null
  # PowerShell 5.1 的 Split-Path 把 -LiteralPath 与 -Leaf 放在互斥参数集里
  # （Parameter set cannot be resolved），所以文件名一律走 .NET。
  Write-Host ("下载 {0} …" -f ([System.IO.Path]::GetFileName($path)))
  Invoke-WebRequest -Uri $url -OutFile $path -UseBasicParsing
  Unblock-File -LiteralPath $path -ErrorAction SilentlyContinue
}

# 优先读 latest.json：GitHub API 对匿名请求有速率限制，latest.json 走的是
# releases/latest 的 CDN 跳转，不占配额。API 只作为兜底。
$manifestUrl = "https://github.com/$repo/releases/latest/download/latest.json"
$manifest = $null
try {
  $manifest = Invoke-RestMethod -Uri $manifestUrl -UseBasicParsing
} catch {
  Write-Host "latest.json 读取失败，改用 GitHub API…" -ForegroundColor Yellow
}

if ($manifest) {
  $manifestVersion = Assert-ReleaseVersion ([string]$manifest.version).TrimStart("v") "latest.json 里的版本号"
  $version = "v" + $manifestVersion
  $installerUri = Assert-ReleaseUrl $manifest.platforms.'windows-x86_64'.url "latest.json 安装包地址"
  $assetName = Get-ReleaseAssetName $installerUri
  $named = Get-ReleaseInstallerMatch $assetName
  if (-not $named.Success) { throw "latest.json 里的安装包名无法识别：$assetName" }
  if ($named.Groups["ver"].Value -ne $manifestVersion) {
    throw "安装包版本 $($named.Groups['ver'].Value) 与 latest.json 的 $manifestVersion 不一致。"
  }
  $installerUrl = $installerUri.AbsoluteUri
  $zipUrl = "https://github.com/$repo/releases/download/$version/maltese-assistant-v$manifestVersion-win64.zip"
} else {
  $headers = @{ "User-Agent" = "maltese-install-script"; "Accept" = "application/vnd.github+json" }
  $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/latest" -Headers $headers
  $version = Assert-ReleaseVersion ([string]$release.tag_name) "GitHub Release tag"
  $asset = $release.assets |
    ForEach-Object {
      # $Matches 只在当前作用域有效，所以匹配要写在 ForEach-Object 里面。
      $named = Get-ReleaseInstallerMatch $_.name
      if ($named.Success) {
        $parsed = $null
        [void][version]::TryParse($named.Groups["ver"].Value, [ref]$parsed)
        [pscustomobject]@{
          Name = $_.name
          Url = $_.browser_download_url
          Version = if ($parsed) { $parsed } else { [version]"0.0.0" }
        }
      }
    } |
    Sort-Object -Property Version -Descending |
    Select-Object -First 1
  if (-not $asset) { throw "没有找到安装包（已同时匹配下划线与连字符命名）。" }
  $installerUri = Assert-ReleaseUrl $asset.Url "Release 安装包地址"
  $assetName = Get-ReleaseAssetName $installerUri
  $installerUrl = $installerUri.AbsoluteUri
  $zipUrl = "https://github.com/$repo/releases/download/$version/maltese-assistant-$version-win64.zip"
}

Assert-ReleaseUrl $zipUrl "便携包地址" | Out-Null

Write-Host ("最新版本：{0}" -f $version)
$work = Join-Path $env:TEMP "maltese-install"
New-Item -ItemType Directory -Force -Path $work | Out-Null

# 找校验和：先试带版本号的命名，再退回不带版本号的那份；某个候选里没有目标条目时
# 继续尝试下一份，全部没有才返回 $null（是否放行交给 Test-Checksum 决定）。
function Get-Checksum([string]$name) {
  foreach ($template in $sumsCandidates) {
    $candidate = $template -f $version
    $sumsPath = Join-Path $work $candidate
    if (Test-Path -LiteralPath $sumsPath) { Remove-Item -LiteralPath $sumsPath -Force }
    try {
      Download "https://github.com/$repo/releases/download/$version/$candidate" $sumsPath
    } catch {
      continue
    }
    $hash = Select-Checksum -Lines (Read-SumsLines $sumsPath) -Name $name
    if ($hash) { return $hash }
    Write-Host ("校验文件 {0} 里没有 {1}，继续尝试下一份…" -f $candidate, $name) -ForegroundColor Yellow
  }
  return $null
}

# 返回 $true 表示实际比对通过；$false 只可能来自显式 -AllowUnverified。
function Test-Checksum([string]$path, [string]$name) {
  $expected = Get-Checksum $name
  $actual = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
  if (-not (Assert-ChecksumAvailable -Expected $expected -Name $name -Version $version -AllowUnverified:$AllowUnverified)) {
    Write-Host ("没有可用校验和，按 -AllowUnverified 跳过比对（实际 {0}）。" -f $actual) -ForegroundColor Yellow
    return $false
  }
  Assert-ChecksumMatches -Expected $expected -Actual $actual -Name $name | Out-Null
  Write-Host "哈希校验通过。" -ForegroundColor Green
  return $true
}

if ($Portable) {
  $zipUri = Assert-ReleaseUrl $zipUrl "便携包地址"
  $zipName = Get-ReleaseAssetName $zipUri
  $zipPath = Join-Path $work $zipName
  Download $zipUrl $zipPath
  $verified = Test-Checksum $zipPath $zipName
  $dest = Join-Path ([Environment]::GetFolderPath("Desktop")) "Maltese"
  New-Item -ItemType Directory -Force -Path $dest | Out-Null
  Write-Host ("解压到 {0} …" -f $dest)
  Expand-Archive -LiteralPath $zipPath -DestinationPath $dest -Force
  Get-ChildItem -LiteralPath $dest -Filter *.exe | ForEach-Object { Unblock-File -LiteralPath $_.FullName -ErrorAction SilentlyContinue }
  $exe = Join-Path $dest "Maltese-assistant.exe"
  if (-not (Test-Path -LiteralPath $exe)) { $exe = Join-Path $dest "maltese-assistant.exe" }
  if (Test-Path -LiteralPath $exe) { Start-Process -FilePath $exe }
  if ($verified) {
    Write-Host ("完成（已校验）：{0}" -f $dest) -ForegroundColor Green
  } else {
    Write-Host ("完成（未校验，-AllowUnverified）：{0}" -f $dest) -ForegroundColor Yellow
  }
  return
}

$target = Join-Path $work $assetName
Download $installerUrl $target
$verified = Test-Checksum $target $assetName

if ($CheckOnly) {
  if ($verified) {
    Write-Host ("已下载并校验：{0}" -f $target) -ForegroundColor Green
  } else {
    Write-Host ("已下载但未校验（-AllowUnverified）：{0}" -f $target) -ForegroundColor Yellow
  }
  return
}

# 安装前先结束正在运行的旧实例，否则单实例插件会让新进程静默退出，看起来像“打不开”。
$running = Get-Process -Name "maltese-assistant" -ErrorAction SilentlyContinue
if ($running) {
  Write-Host ("结束正在运行的 Maltese（{0} 个进程）…" -f @($running).Count)
  $running | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 800
}

Write-Host "静默安装…"
$installer = Start-Process -FilePath $target -ArgumentList "/S" -PassThru
$finished = $true
try {
  Wait-Process -Id $installer.Id -Timeout 180 -ErrorAction Stop
} catch {
  $finished = $false
  Write-Host "安装程序 180 秒没有结束，改为直接替换安装目录里的 exe。" -ForegroundColor Yellow
}

if (-not $finished) {
  Stop-Process -Id $installer.Id -Force -ErrorAction SilentlyContinue
  $installLocation = @(
    "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
    "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*"
  ) | ForEach-Object { Get-ItemProperty $_ -ErrorAction SilentlyContinue } |
    Where-Object { $_.DisplayName -like "*Maltese*" } |
    Select-Object -First 1 -ExpandProperty InstallLocation

  if ($installLocation -and (Test-Path -LiteralPath $installLocation.Trim('"'))) {
    $dir = $installLocation.Trim('"')
    $portableDir = Join-Path $work "portable"
    # 每次回退都从干净目录开始，绝不复用上一轮留下的 exe。
    if (Test-Path -LiteralPath $portableDir) { Remove-Item -LiteralPath $portableDir -Recurse -Force }
    $portableZip = Join-Path $work "portable.zip"
    if (Test-Path -LiteralPath $portableZip) { Remove-Item -LiteralPath $portableZip -Force }
    $zipUri = Assert-ReleaseUrl $zipUrl "便携包地址"
    $zipName = Get-ReleaseAssetName $zipUri
    Download $zipUrl $portableZip
    Test-Checksum $portableZip $zipName | Out-Null
    Expand-Archive -LiteralPath $portableZip -DestinationPath $portableDir -Force
    $newExe = Get-ChildItem -LiteralPath $portableDir -Filter *.exe | Select-Object -First 1
    if ($newExe) {
      Copy-Item -LiteralPath $newExe.FullName -Destination (Join-Path $dir "maltese-assistant.exe") -Force
      Write-Host ("已用便携版覆盖：{0}" -f (Join-Path $dir "maltese-assistant.exe")) -ForegroundColor Green
    }
  }
} else {
  $installer.Refresh()
  if ($installer.ExitCode -ne 0) {
    throw "安装程序退出码 $($installer.ExitCode)，安装没有成功完成。"
  }
}

$installed = $null
$installLocation = @(
  "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
  "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
  "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*"
) | ForEach-Object { Get-ItemProperty $_ -ErrorAction SilentlyContinue } |
  Where-Object { $_.DisplayName -like "*Maltese*" } |
  Select-Object -First 1 -ExpandProperty InstallLocation

$candidates = @()
if ($installLocation) { $candidates += (Join-Path ($installLocation.Trim('"')) "maltese-assistant.exe") }
$candidates += (Join-Path $env:LOCALAPPDATA "Maltese 线条小狗桌面助手\maltese-assistant.exe")
$candidates += (Join-Path $env:LOCALAPPDATA "Maltese\Maltese-assistant.exe")
$candidates += (Join-Path $env:ProgramFiles "Maltese\Maltese-assistant.exe")
$installed = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1

if ($installed) {
  Write-Host ("已安装：{0}" -f $installed) -ForegroundColor Green
  Start-Process -FilePath $installed
} else {
  Write-Host "安装完成，请从开始菜单启动 Maltese。" -ForegroundColor Green
}
