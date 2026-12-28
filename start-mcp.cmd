@echo off
chcp 65001 >nul
title gemini-local-mcp
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-mcp.ps1" %*
if errorlevel 1 pause
