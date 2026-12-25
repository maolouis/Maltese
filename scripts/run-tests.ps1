<#
.SYNOPSIS
    Compiles Maltese Rust library unit tests, embeds the Common-Controls v6 manifest
    into the generated test executable via mt.exe, and runs the test binary directly.

.DESCRIPTION
    Rust's `cargo test --lib` test binaries do not receive the Tauri application manifest,
    causing `0xC0000139` (`STATUS_ENTRYPOINT_NOT_FOUND` for comctl32 TaskDialog APIs) when
    launched directly on Windows. This script compiles with `--no-run`, extracts the exact
    test binary path from Cargo's output, embeds `scripts/test-manifests/common-controls.manifest`
    using Windows SDK `mt.exe`, and executes the patched test binary directly without
    re-linking.

    Interactive desktop GUI tests are skipped by default to avoid flashing desktop windows
    or interfering with the active user session. Pass `-EnableDesktopTests` (or set
    `T71_ENABLE_DESKTOP_TESTS=1`) on a dedicated desktop test machine to run them.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/run-tests.ps1 -TargetDir F:\temp\t71-hotfix-cargo-target
.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -Command "& ./scripts/run-tests.ps1 -TargetDir F:\temp\t71-hotfix-cargo-target -TestArgs @('computer_use','--nocapture')"
.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -Command "& ./scripts/run-tests.ps1 -TargetDir F:\temp\t71-hotfix-cargo-target -TestArgs @('--exact','plugins::plugin_preset_tests::preset_baseline_matches_committed_repo_baseline','--nocapture')"
#>
[CmdletBinding(PositionalBinding = $false)]
param(
    [string]$TargetDir = '',
    [int]$Jobs = 8,
    [switch]$Online,
    [switch]$EnableDesktopTests,
    [string[]]$CargoArgs = @(),
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$TestArgs = @()
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$tauriDir = Join-Path $repoRoot 'src-tauri'
$manifestPath = Join-Path $PSScriptRoot 'test-manifests\common-controls.manifest'

if (-not (Test-Path -LiteralPath $tauriDir -PathType Container)) {
    throw "src-tauri directory not found: $tauriDir"
}
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    throw "Common-Controls manifest not found: $manifestPath"
}

# Ensure standard Windows x86 program dirs exist in stripped worker environments (required by MSVC cc/ring and safe_dir tests).
if ([string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable('ProgramFiles(x86)', 'Process')) -and (Test-Path -LiteralPath 'C:\Program Files (x86)')) {
    [Environment]::SetEnvironmentVariable('ProgramFiles(x86)', 'C:\Program Files (x86)', 'Process')
}
if ([string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable('CommonProgramFiles(x86)', 'Process')) -and (Test-Path -LiteralPath 'C:\Program Files (x86)\Common Files')) {
    [Environment]::SetEnvironmentVariable('CommonProgramFiles(x86)', 'C:\Program Files (x86)\Common Files', 'Process')
}

if (-not [string]::IsNullOrWhiteSpace($TargetDir)) {
    $env:CARGO_TARGET_DIR = $TargetDir
    New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
}
if ($EnableDesktopTests) {
    $env:T71_ENABLE_DESKTOP_TESTS = '1'
}

$effectiveTargetDir = if (-not [string]::IsNullOrWhiteSpace($env:CARGO_TARGET_DIR)) {
    $env:CARGO_TARGET_DIR
} else {
    Join-Path $tauriDir 'target'
}

function Resolve-MtExe {
    $preferred = 'C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\mt.exe'
    if (Test-Path -LiteralPath $preferred -PathType Leaf) {
        return $preferred
    }
    $kitsRoot = 'C:\Program Files (x86)\Windows Kits\10\bin'
    if (Test-Path -LiteralPath $kitsRoot -PathType Container) {
        $found = Get-ChildItem -Path $kitsRoot -Filter 'mt.exe' -Recurse -ErrorAction SilentlyContinue |
            Where-Object { $_.DirectoryName -match '\\x64$' } |
            Sort-Object FullName -Descending |
            Select-Object -First 1
        if ($found) {
            return $found.FullName
        }
    }
    $cmd = Get-Command 'mt.exe' -ErrorAction SilentlyContinue
    if ($cmd) {
        return $cmd.Source
    }
    throw 'Windows SDK mt.exe not found; cannot embed Common-Controls v6 manifest into test binary.'
}

function Invoke-EmbedManifest([string]$MtExe, [string]$Manifest, [string]$BinaryPath) {
    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $MtExe -nologo -manifest $Manifest "-outputresource:$BinaryPath;1" 2>&1 | ForEach-Object {
            if ($_ -is [System.Management.Automation.ErrorRecord]) { Write-Output $_.Exception.Message } else { Write-Output "$_" }
        }
        $mtExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevPref
    }
    if ($mtExit -ne 0) {
        throw "mt.exe failed with exit code $mtExit for $BinaryPath"
    }
}

$cargoCmdArgs = New-Object System.Collections.Generic.List[string]
$cargoCmdArgs.Add('test')
if (-not $Online) {
    $cargoCmdArgs.Add('--offline')
    $cargoCmdArgs.Add('--locked')
}
$cargoCmdArgs.Add('--lib')
$cargoCmdArgs.Add('--no-run')
$cargoCmdArgs.Add('--jobs')
$cargoCmdArgs.Add($Jobs.ToString([System.Globalization.CultureInfo]::InvariantCulture))
foreach ($extra in $CargoArgs) {
    if (-not [string]::IsNullOrWhiteSpace($extra)) {
        $cargoCmdArgs.Add($extra)
    }
}

$buildLines = New-Object System.Collections.Generic.List[string]
Push-Location -LiteralPath $tauriDir
try {
    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & cargo @($cargoCmdArgs.ToArray()) 2>&1 | ForEach-Object {
            $line = if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { "$_" }
            $buildLines.Add($line)
            Write-Output $line
        }
        $buildExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevPref
    }
    if ($buildExit -ne 0) {
        exit $buildExit
    }

    $testExe = $null
    foreach ($line in $buildLines) {
        if ($line -match 'Executable unittests .*\((.+\.exe)\)') {
            $testExe = $Matches[1].Trim()
        }
    }
    if ([string]::IsNullOrWhiteSpace($testExe) -or -not (Test-Path -LiteralPath $testExe -PathType Leaf)) {
        $depsDirFallback = Join-Path $effectiveTargetDir 'debug\deps'
        $latest = Get-ChildItem -Path $depsDirFallback -Filter 'maltese_assistant_lib-*.exe' -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTimeUtc -Descending |
            Select-Object -First 1
        if ($latest) {
            $testExe = $latest.FullName
        }
    }
    if ([string]::IsNullOrWhiteSpace($testExe) -or -not (Test-Path -LiteralPath $testExe -PathType Leaf)) {
        throw "Could not locate compiled maltese_assistant_lib test executable under $effectiveTargetDir"
    }

    $mtExe = Resolve-MtExe
    Write-Output "[run-tests] Embedding Common-Controls v6 manifest into: $testExe"
    Invoke-EmbedManifest -MtExe $mtExe -Manifest $manifestPath -BinaryPath $testExe

    $depsDir = Split-Path -Parent $testExe
    $helperExe = Join-Path $depsDir 'computer-use-driver.exe'
    if (Test-Path -LiteralPath $helperExe -PathType Leaf) {
        Write-Output "[run-tests] Embedding Common-Controls v6 manifest into helper: $helperExe"
        Invoke-EmbedManifest -MtExe $mtExe -Manifest $manifestPath -BinaryPath $helperExe
    }

    # Filter out standalone '--' separators or blank entries if forwarded by caller.
    $forwardedArgs = @($TestArgs | Where-Object { -not [string]::IsNullOrWhiteSpace($_) -and $_ -ne '--' })
    Write-Output ("[run-tests] Running: {0} {1}" -f $testExe, ($forwardedArgs -join ' '))

    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        if ($forwardedArgs.Count -gt 0) {
            & $testExe @forwardedArgs
        } else {
            & $testExe
        }
        $testExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevPref
    }
    exit $testExit
} finally {
    Pop-Location
}
