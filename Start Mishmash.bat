@echo off
rem Double-click me on Windows to start Mishmash.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Mishmash needs Node.js 18 or newer. Get it from https://nodejs.org and try again.
  pause
  exit /b 1
)
node server.js
pause
