@echo off
title Fix Glass Taskbar Icon
echo ============================================
echo  Fix Glass taskbar icon (old icon stuck)
echo ============================================
echo.
echo Why: Windows caches taskbar icons. A pin made from an old
echo Glass build keeps showing the old icon even after updating.
echo.
echo BEFORE you continue:
echo  1. Right-click the Glass icon on your taskbar.
echo  2. Click "Unpin from taskbar".
echo  3. Close Glass completely.
echo.
echo This script clears the Windows icon cache and restarts
echo Explorer. Your screen and taskbar will flicker/disappear
echo for a few seconds. That is normal. No admin rights needed.
echo.
pause
echo.
echo Clearing icon cache and old Glass pins...
del /f /q "%AppData%\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\Glass*.lnk" >nul 2>nul
ie4uinit.exe -show
taskkill /f /im explorer.exe >nul 2>nul
del /f /q "%LocalAppData%\IconCache.db" >nul 2>nul
del /f /q "%LocalAppData%\Microsoft\Windows\Explorer\iconcache_*.db" >nul 2>nul
del /f /q "%LocalAppData%\Microsoft\Windows\Explorer\thumbcache_*.db" >nul 2>nul
start explorer.exe
echo.
echo Done. Now:
echo  1. Open Glass from the Start menu (search "Glass").
echo     Pin THAT one, not an old Glass.exe from Downloads or
echo     the build folder.
echo  2. Right-click its taskbar icon, "Pin to taskbar".
echo  3. The black/white G icon should now stick.
echo.
echo If there are two Glass entries in the Start menu, uninstall
echo the old one in Windows Settings, Apps, then pin again.
echo.
pause
