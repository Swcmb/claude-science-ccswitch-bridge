# Claude Science + CC Switch 启动器
#
# 架构：
#   CC Switch 网关 (15721)  ←  SSE 补字段桥接 (15722)  ←  Claude Science daemon (8000)  ←  GUI
#
# 本脚本负责：
#   1. 确保桥接守护在跑（15722）
#   2. 用正确的 ANTHROPIC_BASE_URL 以 detached 方式拉起 daemon（若未运行）
#   3. 原样启动 Claude Science GUI（它自己 attach 到 8000 的 daemon，无需环境变量）
#
# 为什么 daemon 必须带环境变量：Claude Science 的 base URL 只读 process.env.ANTHROPIC_BASE_URL，
# 不接受 .env 文件、config.toml 或 token 文件内嵌。token 由桥接写进 .oauth-tokens，这里不碰密钥。

$ErrorActionPreference = 'SilentlyContinue'

$bridgePort = 15722
$appExe = Join-Path $env:LOCALAPPDATA 'Programs\ClaudeScience\claude-science.exe'
$startBridge = Join-Path $PSScriptRoot 'start-bridge.ps1'

function Test-Port([int]$p) {
    return [bool](Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)
}

# 1) 确保桥接在跑
if (-not (Test-Port $bridgePort)) {
    if (Test-Path $startBridge) {
        Start-Process -FilePath 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' `
            -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', "`"$startBridge`"" `
            -WindowStyle Hidden
        for ($i = 0; $i -lt 16; $i++) {
            Start-Sleep -Milliseconds 500
            if (Test-Port $bridgePort) { break }
        }
    }
}

if (-not (Test-Path $appExe)) {
    Write-Error "Claude Science not found at $appExe"
    exit 1
}

# 2) 若 daemon 未运行，用正确环境 detached 拉起
if (-not (Test-Port 8000)) {
    $env:ELECTRON_RUN_AS_NODE = $null
    $env:NODE_OPTIONS = $null
    $env:ANTHROPIC_BASE_URL = "http://127.0.0.1:$bridgePort"
    & $appExe serve --detached --no-auto-update 2>&1 | Out-Null
    for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 500
        if (Test-Port 8000) { break }
    }
    $env:ANTHROPIC_BASE_URL = $null
}

# 3) 启动 GUI（无需环境变量，它 attach 到已有 daemon）
$env:ELECTRON_RUN_AS_NODE = $null
$env:NODE_OPTIONS = $null
Start-Process -FilePath $appExe -WorkingDirectory (Split-Path $appExe)