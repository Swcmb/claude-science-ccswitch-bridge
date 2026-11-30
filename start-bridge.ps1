# Claude Science x CC Switch bridge launcher
# Called by scheduled task "CCSwitchBridge". Also safe to run manually.

$ErrorActionPreference = 'Stop'

$bridge = Join-Path $PSScriptRoot 'ccswitch-bridge.mjs'
$logDir = Join-Path $env:USERPROFILE '.claude-science\logs'
$logFile = Join-Path $logDir 'ccswitch-bridge.log'
$port = 15722

if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }

function Write-Log([string]$msg) {
    $line = "[{0}] {1}" -f (Get-Date -Format 's'), $msg
    Add-Content -Path $logFile -Value $line -Encoding utf8
}

# Already listening -> nothing to do.
$listening = $false
try {
    $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction Stop
    if ($conn) { $listening = $true }
} catch { }

if ($listening) {
    Write-Log "bridge already listening on port $port, skip"
    exit 0
}

if (-not (Test-Path $bridge)) {
    Write-Log "FATAL: bridge script not found: $bridge"
    exit 1
}

# Resolve node: prefer a bundled WorkBuddy runtime on this machine, else PATH.
$nodeExe = $null
$versionsDir = Join-Path $env:USERPROFILE '.workbuddy\binaries\node\versions'
if (Test-Path $versionsDir) {
    $candidates = Get-ChildItem -Path $versionsDir -Directory |
        Where-Object { Test-Path (Join-Path $_.FullName 'node.exe') } |
        Sort-Object Name -Descending
    if ($candidates) { $nodeExe = Join-Path $candidates[0].FullName 'node.exe' }
}
if (-not $nodeExe) {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($cmd) { $nodeExe = $cmd.Source }
}
if (-not $nodeExe) {
    Write-Log 'FATAL: node.exe not found'
    exit 1
}

Write-Log "starting bridge: $nodeExe $bridge"

# Run in foreground; the scheduled task keeps this process alive.
& $nodeExe $bridge 2>&1 | ForEach-Object {
    if ($_ -ne $null -and "$_" -ne '') {
        Add-Content -Path $logFile -Value ("[{0}] {1}" -f (Get-Date -Format 's'), $_) -Encoding utf8
    }
}

Write-Log 'bridge process exited'