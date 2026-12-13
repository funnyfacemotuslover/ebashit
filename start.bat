@echo off
chcp 65001 >nul
title RADIO EBASHIT
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  [!] Node.js not found.
  echo      Install LTS from https://nodejs.org and run this file again.
  echo.
  pause
  exit /b 1
)

echo.
echo   ===========================================
echo    RADIO EBASHIT - starting the live stream
echo    Site opens automatically: http://127.0.0.1:8099
echo    Stop radio: Ctrl+C in this window
echo   ===========================================
echo.

set OPEN_BROWSER=1
node server.mjs

echo.
echo  Radio stopped. Press any key to close.
pause >nul
