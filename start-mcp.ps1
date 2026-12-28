<#
    gemini-local-mcp 一键启动（逻辑层）

    由 一键启动.cmd 调用，也可直接运行：
        .\启动.ps1
        .\启动.ps1 -ProjectDir "./workspace;<CLOUD_SYNC_DIR>"
        （多个根目录用分号分隔，也可只传一个）

    这个脚本负责四件事：
        1. 检查 Node.js
        2. 检查 8787 端口有没有被占用（避免重复启动）
        3. 检查 Tailscale 是否运行、Funnel 是否指向 8787，没开就自动开
        4. 前台启动 MCP 服务（关窗口即停）
#>
param(
    # 多个根目录用分号分隔，例如 "D:\A;E:\B"
    [string]$ProjectDir = "./workspace;<CLOUD_SYNC_DIR>"
)

# 拆分为根目录数组（去空白、去空项）
$ProjectDirs = @($ProjectDir -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ })

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
chcp 65001 > $null

$MCP_DIR   = $PSScriptRoot
$PORT      = 8787
$TS        = "$env:ProgramFiles\Tailscale\tailscale.exe"
$TS_GUI    = "$env:ProgramFiles\Tailscale\tailscale-ipn.exe"
$PUBLIC    = "https://laptop-l1a9sqr0.tailb31e39.ts.net"

function Write-Step($n, $text) { Write-Host "`n[$n] $text" -ForegroundColor Cyan }
function Write-Ok($text)       { Write-Host "    √ $text" -ForegroundColor Green }
function Write-Warn2($text)    { Write-Host "    ! $text" -ForegroundColor Yellow }
function Write-Err2($text)     { Write-Host "    × $text" -ForegroundColor Red }

Write-Host ''
Write-Host '==============================================' -ForegroundColor White
Write-Host '  gemini-local-mcp 一键启动' -ForegroundColor White
Write-Host '  Gemini 网页/手机 ←→ 本地项目' -ForegroundColor DarkGray
Write-Host '==============================================' -ForegroundColor White
for ($i = 0; $i -lt $ProjectDirs.Count; $i++) {
    if ($i -eq 0) { Write-Host "  项目沙盒 : $($ProjectDirs[$i])" }
    else          { Write-Host "             $($ProjectDirs[$i])" }
}
Write-Host "  本地端口 : $PORT"
Write-Host "  公网地址 : $PUBLIC/mcp"

# ── 1. Node ───────────────────────────────────────────────
Write-Step 1 '检查 Node.js'
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Write-Err2 '未找到 Node.js，请先安装：https://nodejs.org/'
    Read-Host '按回车退出'
    exit 1
}
Write-Ok "node $(node -v)"

# ── 2. 项目目录 ───────────────────────────────────────────
$missing = @($ProjectDirs | Where-Object { -not (Test-Path -LiteralPath $_) })
if ($missing.Count -gt 0) {
    Write-Err2 "项目目录不存在：$($missing -join '; ')"
    Read-Host '按回车退出'
    exit 1
}
Write-Ok "目录存在（共 $($ProjectDirs.Count) 个根目录）"

# ── 3. 端口占用 ───────────────────────────────────────────
Write-Step 2 "检查端口 $PORT"
$busy = Get-NetTCPConnection -LocalPort $PORT -State Listen -ErrorAction SilentlyContinue
if ($busy) {
    $pidBusy = ($busy | Select-Object -First 1).OwningProcess
    $procName = (Get-Process -Id $pidBusy -ErrorAction SilentlyContinue).ProcessName
    Write-Warn2 "端口已被占用（PID $pidBusy / $procName）"
    Write-Host '    说明：服务已经在一个窗口里跑着了，不需要再启动一次。' -ForegroundColor DarkGray
    Write-Host "    直接去 Gemini 用，或先关掉那个黑框再双击本脚本。"
    Write-Host ''
    Read-Host '按回车退出'
    exit 0
}
Write-Ok '端口空闲'

# ── 4. Tailscale ──────────────────────────────────────────
Write-Step 3 '检查 Tailscale'
if (-not (Test-Path -LiteralPath $TS)) {
    Write-Err2 "未找到 Tailscale：$TS"
    Write-Host '    下载：https://tailscale.com/download/windows' -ForegroundColor DarkGray
    Read-Host '按回车退出'
    exit 1
}

$tsUp = $false
try {
    $null = & $TS status 2>&1
    $tsUp = ($LASTEXITCODE -eq 0)
} catch { $tsUp = $false }

if (-not $tsUp) {
    Write-Warn2 'Tailscale 未运行，尝试启动客户端…'
    if (Test-Path -LiteralPath $TS_GUI) {
        Start-Process -FilePath $TS_GUI
        for ($i = 0; $i -lt 15; $i++) {
            Start-Sleep -Seconds 2
            try { $null = & $TS status 2>&1; if ($LASTEXITCODE -eq 0) { $tsUp = $true; break } } catch {}
        }
    }
}
if (-not $tsUp) {
    Write-Err2 'Tailscale 仍不可用。请手动打开 Tailscale 并登录后重试。'
    Read-Host '按回车退出'
    exit 1
}
Write-Ok 'Tailscale 在线'

# ── 5. Funnel ─────────────────────────────────────────────
Write-Step 4 "检查 Funnel → $PORT"
$funnelOk = $false
try {
    $fs = & $TS funnel status 2>&1 | Out-String
    $funnelOk = ($fs -match "127\.0\.0\.1:$PORT")
} catch { $funnelOk = $false }

if ($funnelOk) {
    Write-Ok 'Funnel 已在指向本服务'
} else {
    Write-Warn2 'Funnel 未指向本服务，正在开启…'
    try {
        $null = & $TS funnel --bg $PORT 2>&1
    } catch {}
    Start-Sleep -Seconds 2
    try {
        $fs = & $TS funnel status 2>&1 | Out-String
        $funnelOk = ($fs -match "127\.0\.0\.1:$PORT")
    } catch {}
    if ($funnelOk) {
        Write-Ok 'Funnel 已开启'
    } else {
        Write-Warn2 'Funnel 未能确认开启。若浏览器打开公网地址显示 502/打不开，'
        Write-Host '    请在另一个窗口手动执行： tailscale funnel --bg 8787' -ForegroundColor DarkGray
    }
}

# ── 6. 启动服务 ───────────────────────────────────────────
Write-Step 5 '启动本地 MCP 服务'
Write-Host '    （关闭本窗口 = 服务停止；公网入口需 tailscale funnel reset 才彻底关闭）' -ForegroundColor DarkGray
Write-Host ''

Set-Location -LiteralPath $MCP_DIR
if (-not (Test-Path (Join-Path $MCP_DIR 'node_modules'))) {
    Write-Warn2 '未检测到 node_modules，正在安装依赖（首次会慢一些）…'
    npm install
    if ($LASTEXITCODE -ne 0) {
        Write-Err2 'npm install 失败，检查网络或代理'
        Read-Host '按回车退出'
        exit 1
    }
}

$nodeArgs = @((Join-Path $MCP_DIR 'server.mjs'))
foreach ($d in $ProjectDirs) { $nodeArgs += @('--project', $d) }
& node @nodeArgs

Write-Host ''
Write-Host '[退出] 服务已停止。' -ForegroundColor Yellow
Write-Host '       公网通道仍在（Tailscale 侧），彻底关闭请执行： tailscale funnel reset' -ForegroundColor DarkGray
Read-Host '按回车关闭窗口'
