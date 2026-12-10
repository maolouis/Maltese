# 行为级单测载体：dot-source scripts/install-latest.ps1 -LoadOnly（同一份生产代码，
# 只加载常量与纯校验函数），跑一遍校验函数并输出 JSON。
# Node 测试会解析这份 JSON，所以这里只打印结果，不打印任何密钥/口令。
param([Parameter(Mandatory)][string]$ScriptPath)

$ErrorActionPreference = "Continue"
# 结果里带中文报错文案；Windows PowerShell 5.1 默认按 OEM 代码页写管道，
# Node 按 UTF-8 读会变乱码，所以这里显式把控制台输出编码定为 UTF-8。
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
. $ScriptPath -LoadOnly

function Test-Throws {
  param([scriptblock]$Block)
  try { & $Block | Out-Null; return $false } catch { return $true }
}

$results = [ordered]@{}

# URL：只认 HTTPS + 受信任域名。
$results.httpsHost = (Assert-ReleaseUrl "https://github.com/a/Maltese-2.0.10-x64-setup.exe" "x").Host
$results.rejectHttp = Test-Throws { Assert-ReleaseUrl "http://github.com/a/b.exe" "x" }
$results.rejectFileScheme = Test-Throws { Assert-ReleaseUrl "file:///C:/b.exe" "x" }
$results.rejectUntrustedHost = Test-Throws { Assert-ReleaseUrl "https://evil.example/b.exe" "x" }
$results.rejectRelative = Test-Throws { Assert-ReleaseUrl "b.exe" "x" }
$results.rejectEmpty = Test-Throws { Assert-ReleaseUrl "" "x" }
$results.assetName = Get-ReleaseAssetName (Assert-ReleaseUrl "https://github.com/a/Maltese-2.0.10-x64-setup.exe" "x")
$results.rejectEncodedSlash = Test-Throws {
  $u = Assert-ReleaseUrl "https://github.com/a/b%2F..%2Fevil.exe" "x"
  Get-ReleaseAssetName $u | Out-Null
}
$results.rejectAdsColon = Test-Throws {
  $u = Assert-ReleaseUrl "https://github.com/a/setup.exe%3Astream" "x"
  Get-ReleaseAssetName $u | Out-Null
}

# 版本号：严格 semver，拒绝注入与路径分隔符。
$results.versionOk = Assert-ReleaseVersion "v2.0.10"
$results.versionPrerelease = Assert-ReleaseVersion "v2.0.11-beta.1"
$results.rejectVersionInjection = Test-Throws { Assert-ReleaseVersion "2.0.10; rm -rf /" }
$results.rejectVersionPath = Test-Throws { Assert-ReleaseVersion "..\2.0.10" }
$results.rejectVersionSuffix = Test-Throws { Assert-ReleaseVersion "2.0.10.exe" }

# 安装包名：双命名 + 版本段必须是 semver。
$results.matchUnderscore = (Get-ReleaseInstallerMatch "Maltese_2.0.10_x64-setup.exe").Groups["ver"].Value
$results.matchHyphen = (Get-ReleaseInstallerMatch "Maltese-2.0.7-x64-setup.exe").Groups["ver"].Value
$results.rejectBilliards = (Get-ReleaseInstallerMatch "Maltese-assistant.exe").Success
$results.rejectWideVersion = (Get-ReleaseInstallerMatch "Maltese_2.0.10 beta_x64-setup.exe").Success
$results.rejectSigSuffix = (Get-ReleaseInstallerMatch "Maltese_2.0.10_x64-setup.exe.sig").Success

# 校验和行：`*` 二进制前缀、缺条目、缺校验和 fail-closed。
$sums = @(
  "# SHA256SUMS-v2.0.10"
  (("a" * 64) + "  Maltese-2.0.10-x64-setup.exe")
  (("B" * 64) + " *maltese-assistant-v2.0.10-win64.zip")
)
$results.sumPlain = Select-Checksum -Lines $sums -Name "Maltese-2.0.10-x64-setup.exe"
$results.sumStar = Select-Checksum -Lines $sums -Name "maltese-assistant-v2.0.10-win64.zip"
$results.sumMissing = [string](Select-Checksum -Lines $sums -Name "missing.zip")
$results.rejectMissingChecksum = Test-Throws { Assert-ChecksumAvailable -Expected $null -Name "missing.zip" -Version "v2.0.10" }
$results.missingChecksumMessage = try {
  Assert-ChecksumAvailable -Expected $null -Name "missing.zip" -Version "v2.0.10"
  ""
} catch { $_.Exception.Message }
$results.allowUnverifiedReturnsFalse = (Assert-ChecksumAvailable -Expected $null -Name "missing.zip" -Version "v2.0.10" -AllowUnverified) -eq $false
$results.presentChecksumReturnsTrue = (Assert-ChecksumAvailable -Expected ("a" * 64) -Name "x.zip" -Version "v2.0.10") -eq $true
$results.rejectMismatch = Test-Throws { Assert-ChecksumMatches -Expected ("a" * 64) -Actual ("b" * 64) -Name "x.zip" }
$results.matchOk = (Assert-ChecksumMatches -Expected ("a" * 64) -Actual ("a" * 64) -Name "x.zip") -eq $true

# 带 BOM 的校验和文件（Windows PowerShell 5.1 下最容易读错首行）。
$bomFile = Join-Path ([System.IO.Path]::GetTempPath()) ("maltese-sums-" + [guid]::NewGuid().ToString("N") + ".txt")
try {
  $bomText = [string][char]0xFEFF + ("c" * 64) + "  bom.zip`r`n"
  [System.IO.File]::WriteAllText($bomFile, $bomText, (New-Object System.Text.UTF8Encoding($true)))
  $results.bomHash = Select-Checksum -Lines (Read-SumsLines $bomFile) -Name "bom.zip"
} finally {
  if (Test-Path -LiteralPath $bomFile) { Remove-Item -LiteralPath $bomFile -Force }
}

$results | ConvertTo-Json -Compress
