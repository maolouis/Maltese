# install-latest.ps1 的纯函数库：URL / 版本 / 资产名校验与 SHA-256 解析。
#
# 单独成文件是为了能脱离网络被单测直接 dot-source（install-latest.ps1 是
# v2.0.8–v2.0.10 用户的手动桥接入口，下载的是没有 Authenticode 签名的安装包，
# 所以这里的每个校验都必须是 fail-closed，且行为可测）。
#
# 约定：函数只做校验/解析，不做下载；任何不合规输入直接 throw。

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
    [string]$Version = "",
    [switch]$AllowUnverified
  )
  if ($Expected) { return $true }
  if ($AllowUnverified) { return $false }
  # 报错里要给出真实尝试过的文件名，不能把 "{0}" 模板原样抛给用户。
  $tried = @($script:ReleaseSumsCandidates | ForEach-Object { if ($Version) { $_ -f $Version } else { $_ } })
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
