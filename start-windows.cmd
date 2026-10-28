@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required. Install Node.js 22.19 or newer, then reopen this file.
  echo https://nodejs.org/en/download
  pause
  exit /b 1
)
node scripts\deploy-windows.mjs
set "APP_EXIT_CODE=%errorlevel%"
echo.
echo The launcher has stopped. Database files and WhatsApp login data are preserved.
pause
exit /b %APP_EXIT_CODE%
