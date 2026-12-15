@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows-startup.ps1" -Action Disable
if errorlevel 1 (
    pause
    exit /b 1
)
pause
