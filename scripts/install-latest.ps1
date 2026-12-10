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
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts\install-latest.ps1            # 下载并静默安装
#   powershell -ExecutionPolicy Bypass -File scripts\install-latest.ps1 -CheckOnly # 只下载校验，不安装
#   powershell -ExecutionPolicy Bypass -File scripts\install-latest.ps1 -Portable  # 下载便携版到桌面

param(
  [switch]$CheckOnly,
  [switch]$Portable
)

$ErrorActionPreference = "Stop"
$repo = "maolouis/Maltese"

# 资产命名有两代：2.0.7 及以前是 ASCII 连字符名（Maltese-2.0.7-x64-setup.exe），
# 2.0.9 起直接上传 NSIS 原生名（Maltese_2.0.10_x64-setup.exe）。兜底匹配必须两者都认，
# 否则 latest.json 缺失时（2.0.9/2.0.10）会报「没有找到安装包」。
$installerPattern = '^Maltese[_-](?<ver>.+?)[_-]x64-setup\.exe$'
# 校验和文件同样有两代命名：带版本号（SHA256SUMS-v2.0.7.txt）与不带（SHA256SUMS.txt）。
$sumsCandidates = @("SHA256SUMS-{0}.txt", "SHA256SUMS.txt")
$utf8 = New-Object System.Text.UTF8Encoding($false)

function Download([string]$url, [string]$path) {
  Write-Host ("下载 {0} …" -f (Split-Path $path -Leaf))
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
  $version = "v" + $manifest.version
  $installerUrl = $manifest.platforms.'windows-x86_64'.url
  if (-not $installerUrl) { throw "latest.json 里没有 windows-x86_64 的下载地址。" }
  $assetName = Split-Path $installerUrl -Leaf
  if (-not ($assetName -match $installerPattern)) { throw "latest.json 里的安装包名无法识别：$assetName" }
  $zipUrl = "https://github.com/$repo/releases/download/$version/maltese-assistant-v$($manifest.version)-win64.zip"
} else {
  $headers = @{ "User-Agent" = "maltese-install-script"; "Accept" = "application/vnd.github+json" }
  $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/latest" -Headers $headers
  $version = $release.tag_name
  $asset = $release.assets |
    ForEach-Object {
      # $Matches 只在当前作用域有效，所以匹配要写在 ForEach-Object 里面。
      if ($_.name -match $installerPattern) {
        $parsed = $null
        [void][version]::TryParse($Matches['ver'], [ref]$parsed)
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
  $installerUrl = $asset.Url
  $assetName = $asset.Name
  $zipUrl = "https://github.com/$repo/releases/download/$version/maltese-assistant-$version-win64.zip"
}

Write-Host ("最新版本：{0}" -f $version)
$work = Join-Path $env:TEMP "maltese-install"
New-Item -ItemType Directory -Force -Path $work | Out-Null

# 找校验和：先试带版本号的命名，再退回不带版本号的那份；两份都不在就跳过（只提示）。
function Get-Checksum([string]$name) {
  $sumsPath = Join-Path $work "SHA256SUMS.txt"
  foreach ($template in $sumsCandidates) {
    $candidate = $template -f $version
    try {
      Invoke-WebRequest -Uri "https://github.com/$repo/releases/download/$version/$candidate" -OutFile $sumsPath -UseBasicParsing
      foreach ($line in Get-Content -LiteralPath $sumsPath) {
        if ($line -match "^\s*([0-9a-fA-F]{64})\s+\*?(.+)$" -and $Matches[2].Trim() -eq $name) {
          return $Matches[1].ToLower()
        }
      }
      Write-Host ("校验文件 {0} 里没有 {1}。" -f $candidate, $name) -ForegroundColor Yellow
      return $null
    } catch {
      continue
    }
  }
  return $null
}

function Test-Checksum([string]$path, [string]$name) {
  $expected = Get-Checksum $name
  $actual = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLower()
  if (-not $expected) {
    Write-Host ("没有可用的校验和，跳过比对（实际 {0}）。" -f $actual) -ForegroundColor Yellow
    return
  }
  if ($expected -ne $actual) { throw "哈希不匹配，文件可能下载损坏：期望 $expected，实际 $actual" }
  Write-Host "哈希校验通过。" -ForegroundColor Green
}

if ($Portable) {
  $zipName = Split-Path $zipUrl -Leaf
  $zipPath = Join-Path $work $zipName
  Download $zipUrl $zipPath
  Test-Checksum $zipPath $zipName
  $dest = Join-Path ([Environment]::GetFolderPath("Desktop")) "Maltese"
  New-Item -ItemType Directory -Force -Path $dest | Out-Null
  Write-Host ("解压到 {0} …" -f $dest)
  Expand-Archive -LiteralPath $zipPath -DestinationPath $dest -Force
  Get-ChildItem $dest -Filter *.exe | ForEach-Object { Unblock-File -LiteralPath $_.FullName -ErrorAction SilentlyContinue }
  $exe = Join-Path $dest "Maltese-assistant.exe"
  if (-not (Test-Path -LiteralPath $exe)) { $exe = Join-Path $dest "maltese-assistant.exe" }
  if (Test-Path -LiteralPath $exe) { Start-Process -FilePath $exe }
  Write-Host ("完成：{0}" -f $dest) -ForegroundColor Green
  return
}

$target = Join-Path $work $assetName
Download $installerUrl $target
Test-Checksum $target $assetName

if ($CheckOnly) {
  Write-Host ("已下载并校验：{0}" -f $target) -ForegroundColor Green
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
    if (-not (Test-Path -LiteralPath $portableDir)) {
      Download $zipUrl (Join-Path $work "portable.zip")
      Expand-Archive -LiteralPath (Join-Path $work "portable.zip") -DestinationPath $portableDir -Force
    }
    $newExe = Get-ChildItem $portableDir -Filter *.exe | Select-Object -First 1
    if ($newExe) {
      Copy-Item $newExe.FullName (Join-Path $dir "maltese-assistant.exe") -Force
      Write-Host ("已用便携版覆盖：{0}" -f (Join-Path $dir "maltese-assistant.exe")) -ForegroundColor Green
    }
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
