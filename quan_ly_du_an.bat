@echo off
setlocal
title DRobotExam - Quan ly du an
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\project-manager.ps1"
if errorlevel 1 pause
