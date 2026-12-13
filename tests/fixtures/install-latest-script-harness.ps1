# 行为级回归载体：真正执行 scripts/install-latest.ps1（-CheckOnly 路径、含 Download），
# 只把 Invoke-RestMethod / Invoke-WebRequest / Unblock-File 三个网络与外壳调用替换成本地桩，
# 其余代码（URL/版本/文件名校验、校验和候选回退、fail-closed、哈希比对）全部跑真实实现。
#
# 输出写进 $OutJson（UTF-8 文件，避免 Windows PowerShell 5.1 控制台代码页把中文弄乱）。
param(
  [Parameter(Mandatory)][string]$ScriptPath,
  [Parameter(Mandatory)][string]$FixtureDir,
  [Parameter(Mandatory)][string]$Case,
  [Parameter(Mandatory)][string]$WorkDir,
  [Parameter(Mandatory)][string]$OutJson
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
New-Item -ItemType Directory -Force -Path $FixtureDir | Out-Null
New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null

$installerName = "Maltese-2.0.11-x64-setup.exe"
$version = "v2.0.11"
$installerPath = Join-Path $FixtureDir $installerName
[System.IO.File]::WriteAllText($installerPath, ("fixture installer bytes " + [guid]::NewGuid().ToString("N")))
$installerHash = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256).Hash.ToLowerInvariant()

$manifestPath = Join-Path $FixtureDir "latest.json"
$manifest = [ordered]@{
  version = "2.0.11"
  notes = "fixture"
  pub_date = "2026-12-10T00:00:00Z"
  platforms = [ordered]@{
    "windows-x86_64" = [ordered]@{
      signature = "fixture-signature"
      url = "https://github.com/maolouis/Maltese/releases/download/$version/$installerName"
    }
  }
}
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$utf8Bom = New-Object System.Text.UTF8Encoding($true)
[System.IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 6), $utf8NoBom)

$sumsVersioned = Join-Path $FixtureDir "SHA256SUMS-$version.txt"
$sumsBare = Join-Path $FixtureDir "SHA256SUMS.txt"
$unrelated = ("0" * 64) + "  Maltese-2.0.10-x64-setup.exe`r`n"

switch ($Case) {
  "ok" {
    [System.IO.File]::WriteAllText($sumsVersioned, ($installerHash + "  " + $installerName + "`r`n"), $utf8Bom)
  }
  "iex" {
    # 模拟 README 的 `irm .../install-latest.ps1 | iex`：同样走默认（非 -CheckOnly）流程，
    # 校验和文件按正常路径提供；安装动作由下面的 Start-Process 桩挡掉。
    [System.IO.File]::WriteAllText($sumsVersioned, ($installerHash + "  " + $installerName + "`r`n"), $utf8Bom)
  }
  "bare-only" {
    # 带版本的校验和文件 404（stub 抛错），只有 SHA256SUMS.txt 有 `*` 前缀的条目。
    [System.IO.File]::WriteAllText($sumsBare, ($installerHash + " *" + $installerName + "`r`n"), $utf8Bom)
  }
  "missing-entry" {
    [System.IO.File]::WriteAllText($sumsVersioned, $unrelated, $utf8Bom)
    [System.IO.File]::WriteAllText($sumsBare, $unrelated, $utf8Bom)
  }
  "tampered" {
    [System.IO.File]::WriteAllText($sumsVersioned, (("f" * 64) + "  " + $installerName + "`r`n"), $utf8Bom)
  }
  "allow-unverified" {
    # 两份校验和都不存在，靠显式开关跳过。
  }
  default { throw "unknown case: $Case" }
}

function Invoke-RestMethod {
  [CmdletBinding()]
  param($Uri, [switch]$UseBasicParsing, $Headers)
  if ((([string]$Uri) -like "*latest.json")) {
    return (Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json)
  }
  throw "unexpected REST request: $Uri"
}

function Invoke-WebRequest {
  [CmdletBinding()]
  param($Uri, [string]$OutFile, [switch]$UseBasicParsing)
  $leaf = [System.IO.Path]::GetFileName(([System.Uri]$Uri).AbsolutePath)
  $source = $null
  if ($leaf -eq "latest.json") {
    $source = $manifestPath
  } elseif ($leaf -eq "SHA256SUMS-$version.txt") {
    if (-not (Test-Path -LiteralPath $sumsVersioned)) { throw "404 for $leaf" }
    $source = $sumsVersioned
  } elseif ($leaf -eq "SHA256SUMS.txt") {
    if (-not (Test-Path -LiteralPath $sumsBare)) { throw "404 for $leaf" }
    $source = $sumsBare
  } elseif ($leaf -eq $installerName) {
    $source = $installerPath
  } else {
    throw "unexpected download: $Uri"
  }
  Copy-Item -LiteralPath $source -Destination $OutFile -Force
}

function Unblock-File {
  [CmdletBinding()]
  param([Parameter(Mandatory)][string]$LiteralPath)
}

# 下面三个桩只在 iex 用例（默认安装流程）里会被调用，用来阻止测试机真的安装/启动/杀进程。
function Get-Process {
  [CmdletBinding()]
  param([string]$Name)
  return @()
}

function Stop-Process {
  [CmdletBinding()]
  param([int]$Id, [switch]$Force)
}

function Wait-Process {
  [CmdletBinding()]
  param([int]$Id, [int]$Timeout)
}

function Start-Process {
  [CmdletBinding()]
  param([string]$FilePath, [string]$ArgumentList, [switch]$PassThru)
  $fake = [pscustomobject]@{ Id = 4242; ExitCode = 0 }
  $fake | Add-Member -MemberType ScriptMethod -Name Refresh -Value { }
  return $fake
}

$env:TEMP = $WorkDir
$env:TMP = $WorkDir

$result = [ordered]@{ Case = $Case; Ok = $false; Threw = $false; Message = ""; Output = "" }

if ($Case -eq "iex") {
  # iex 没有脚本文件路径：把 $PSScriptRoot 清空，等价于 `irm ... | iex` 的作用域。
  $blank = Join-Path $WorkDir "blank"
  New-Item -ItemType Directory -Force -Path $blank | Out-Null
  $savedPSScriptRoot = $PSScriptRoot
  $PSScriptRoot = ""
  Push-Location $blank
  try {
    $stream = & { Get-Content -Raw -LiteralPath $ScriptPath | Invoke-Expression } 6>&1
    $result.Ok = $true
    $result.Output = ($stream | Out-String)
    $result.PWD = (Get-Location).Path
  } catch {
    $result.Threw = $true
    $result.Message = $_.Exception.Message
  } finally {
    Pop-Location
    $PSScriptRoot = $savedPSScriptRoot
  }
} else {
  $switches = @{ CheckOnly = $true }
  if ($Case -eq "allow-unverified") { $switches.AllowUnverified = $true }

  try {
    $stream = & { . $ScriptPath @switches } 6>&1
    $result.Ok = $true
    $result.Output = ($stream | Out-String)
  } catch {
    $result.Threw = $true
    $result.Message = $_.Exception.Message
  }
}

[System.IO.File]::WriteAllText($OutJson, ($result | ConvertTo-Json -Depth 4 -Compress), $utf8NoBom)
