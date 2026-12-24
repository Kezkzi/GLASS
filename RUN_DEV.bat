@echo off
title Run Glass Browser (dev)
cd /d "%~dp0"
where cargo >nul 2>nul
if errorlevel 1 ( echo Rust missing. See BUILD.bat instructions / README.md & pause & exit /b 1 )
where node >nul 2>nul
if errorlevel 1 ( echo Node missing. Install Node LTS from https://nodejs.org & pause & exit /b 1 )
if not exist node_modules call npm install
call npx tauri dev
pause
