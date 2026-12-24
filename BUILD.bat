@echo off
title Build Glass Browser
cd /d "%~dp0"
echo ============================================
echo  Glass Browser - Build
echo ============================================
echo.
where cargo >nul 2>nul
if errorlevel 1 (
  echo Rust is not installed yet.
  echo 1. Install Rust from https://rustup.rs  ^(run rustup-init.exe, press Enter for defaults^)
  echo 2. Install Node LTS from https://nodejs.org
  echo 3. Install Visual Studio Build Tools from https://visualstudio.microsoft.com/visual-cpp-build-tools/
  echo    In the installer tick: Desktop development with C++
  echo 4. Restart this PC, then double-click BUILD.bat again.
  echo.
  echo No install? Use the GitHub Actions build instead, see README.md.
  pause
  exit /b 1
)
where node >nul 2>nul
if errorlevel 1 (
  echo Node is not installed yet. Install Node LTS from https://nodejs.org then run BUILD.bat again.
  pause
  exit /b 1
)
echo Installing the Tauri build tool, first time only, this can take a few minutes...
call npm install
if errorlevel 1 ( echo npm install failed. & pause & exit /b 1 )
echo.
echo Building Glass... first build compiles a lot of Rust, give it 5 to 15 minutes.
rem Force the app icon to be re-embedded: incremental builds can keep
rem an old icon resource in Glass.exe even after icons change.
if exist "src-tauri\target\release\glass.exe" del /f /q "src-tauri\target\release\glass.exe"
pushd src-tauri
call cargo clean -p glass >nul 2>nul
popd
call npx tauri build
if errorlevel 1 ( echo Build failed. Screenshot the red error text and send it to Goybee. & pause & exit /b 1 )
echo.
echo Done. Opening the folder with the installer...
start "" "src-tauri\target\release\bundle\nsis"
echo The .exe in that folder is the installer. There is also a ready Glass.exe in src-tauri\target\release
pause
