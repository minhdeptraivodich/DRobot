@echo off
setlocal
cd /d "%~dp0"
node scripts\mqtt-data-tunnel.mjs
if errorlevel 1 pause
