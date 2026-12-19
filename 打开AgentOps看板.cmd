@echo off
cd /d "%~dp0"
powershell.exe -NoLogo -ExecutionPolicy Bypass -File "%~dp0run-agentops-dashboard.ps1"
if errorlevel 1 pause
