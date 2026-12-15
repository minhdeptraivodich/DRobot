@echo off
setlocal
cd /d "%~dp0mqtt-data-server"
if not exist .env (
  echo Thieu mqtt-data-server\.env. Xem mqtt-data-server\README.md truoc khi chay.
  pause
  exit /b 1
)
call npm.cmd start
if errorlevel 1 pause
