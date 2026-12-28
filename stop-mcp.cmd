@echo off
chcp 65001 >nul
title gemini-local-mcp stop
echo.
echo ==============================================
echo   gemini-local-mcp  STOP
echo ==============================================
echo.
set "FOUND="
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8787" ^| findstr "LISTENING"') do (
    set "FOUND=1"
    echo   killing PID %%p ...
    taskkill /PID %%p /F >nul 2>&1
)
if not defined FOUND (
    echo   no service running on 8787
) else (
    echo   local service stopped
)
echo.
echo   Public tunnel is still on.
echo   To close it too:  tailscale funnel reset
echo.
pause
