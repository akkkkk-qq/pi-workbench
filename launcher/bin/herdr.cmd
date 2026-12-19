@echo off
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\..\run-herdr.ps1" %*
exit /b %errorlevel%
