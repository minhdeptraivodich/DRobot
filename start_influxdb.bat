@echo off
setlocal
title Robot Monitor - InfluxDB
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-influxdb.ps1"
if errorlevel 1 (
    pause
    exit /b 1
)
