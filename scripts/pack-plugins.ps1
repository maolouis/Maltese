# 把 examples/plugins 下的每个插件打成一个独立 zip，供插件中心「安装插件」直接装。
# 用法：powershell -File scripts/pack-plugins.ps1 [-OutputDir <目录>] [-Exclude a,b] [-IncludeExcluded]
# 默认输出到仓库的 dist-plugins\，可以指到安装目录的 plugins\ 方便本机安装。
# 默认排除 billiards、hello-world（Item #138：台球插件仍有问题、hello-world 只是示例插件，
# 不跟随 2.0.11 上线）。本机自用想打全量时加 -IncludeExcluded。
param(
    [string]$OutputDir = "dist-plugins",
    [string[]]$Exclude = @("billiards", "hello-world"),
    [switch]$IncludeExcluded
)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$sourceRoot = Join-Path $repo "examples\plugins"
$out = $OutputDir
if (-not [System.IO.Path]::IsPathRooted($out)) {
    $out = Join-Path $repo $out
}
New-Item -ItemType Directory -Force -Path $out | Out-Null

$skip = @()
if (-not $IncludeExcluded) {
    # -File mode passes "-Exclude a,b" as one literal string, so split again.
    $skip = @($Exclude | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim().ToLowerInvariant() } | Where-Object { $_ })
}
if ($skip.Count -gt 0) {
    Write-Output ("排除插件：" + ($skip -join ", ") + "（Item #138，源码保留在 examples\plugins）")
}

Get-ChildItem -LiteralPath $sourceRoot -Directory | ForEach-Object {
    if ($skip -contains $_.Name.ToLowerInvariant()) {
        # 复用同一个输出目录时，上一轮（-IncludeExcluded 或旧版本）留下的 zip
        # 不能被当成本次产物，否则发版目录里会继续混进被排除的插件。
        $stale = Join-Path $out ($_.Name + ".zip")
        if (Test-Path -LiteralPath $stale) {
            Remove-Item -LiteralPath $stale -Force
            Write-Output "清理旧包 $($_.Name).zip（该插件已被排除）"
        }
        return
    }
    $manifest = Join-Path $_.FullName "plugin.json"
    if (-not (Test-Path -LiteralPath $manifest)) {
        Write-Warning "跳过 $($_.Name)：没有 plugin.json"
        return
    }
    $zip = Join-Path $out ($_.Name + ".zip")
    if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }
    # zip 里带一层同名目录，解压后即插件根目录
    Compress-Archive -LiteralPath $_.FullName -DestinationPath $zip -CompressionLevel Optimal
    Write-Output "$($_.Name).zip  $((Get-Item -LiteralPath $zip).Length) bytes -> $out"
}
