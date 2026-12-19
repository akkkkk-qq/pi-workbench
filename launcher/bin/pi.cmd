@echo off
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\command-pi.ps1" %*
exit /b %errorlevel%
