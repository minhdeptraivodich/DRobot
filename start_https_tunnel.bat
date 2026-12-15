@echo off
setlocal
cd /d "%~dp0"
python scripts\quick_tunnel.py %*
if errorlevel 1 pause
