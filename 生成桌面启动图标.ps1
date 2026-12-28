<#
    生成桌面一键启动图标

    用法（二选一）：
        1) 在资源管理器里进到目标项目文件夹 → 地址栏输入 powershell 回车 → 运行：
             & "C:\gemini-local-mcp\生成桌面启动图标.ps1"
           脚本会自动读取当前目录作为项目路径

        2) 直接指定路径：
             & "C:\gemini-local-mcp\生成桌面启动图标.ps1" -ProjectDir "D:\Projects\我的项目"

    产出：桌面上的 .bat 文件，双击即启动服务并指向该项目的沙盒
#>
param(
    [string]$ProjectDir = "",
    [string]$ShortcutName = ""
)

$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
chcp 65001 > $null

# 没传路径就用当前 PowerShell 所在目录
if ($ProjectDir -eq '') {
    $ProjectDir = (Get-Location).Path
}

if (-not (Test-Path -LiteralPath $ProjectDir)) {
    Write-Host "[失败] 项目目录不存在：$ProjectDir" -ForegroundColor Red
    exit 1
}
$ProjectDir = (Resolve-Path -LiteralPath $ProjectDir).Path

# 安全检查：不允许把服务目录本身当项目目录
if ($ProjectDir.TrimEnd('\') -ieq 'C:\gemini-local-mcp') {
    Write-Host '[失败] 不能把 C:\gemini-local-mcp 本身设成项目目录，凭据文件会被暴露。' -ForegroundColor Red
    exit 1
}

if ($ShortcutName -eq '') {
    $ShortcutName = Split-Path -Leaf $ProjectDir
}

$launcher = Join-Path 'C:\gemini-local-mcp' 'start-mcp.cmd'
$target = Join-Path ([Environment]::GetFolderPath('Desktop')) "启动MCP-$ShortcutName.bat"

$lines = @(
    '@echo off',
    'chcp 65001 >nul',
    "call `"$launcher`" -ProjectDir `"$ProjectDir`"",
    'if errorlevel 1 pause'
)
[System.IO.File]::WriteAllText($target, (($lines -join "`r`n") + "`r`n"), [System.Text.Encoding]::Default)

Write-Host ''
Write-Host '[完成] 桌面图标已生成' -ForegroundColor Green
Write-Host "  文件  : $target"
Write-Host "  指向  : $ProjectDir"
Write-Host ''
Write-Host '下次双击该图标即可启动；用完后关闭黑框，本地服务就断了。' -ForegroundColor Cyan
