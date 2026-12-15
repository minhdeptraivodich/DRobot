@echo off
cd /d "%~dp0"
if not exist "backend\.env" (
  echo [LOI] Chua co backend\.env. Hay cau hinh MQTT va API_KEY truoc.
  pause
  exit /b 1
)
node --env-file=backend/.env backend/mqtt-bridge.mjs
if errorlevel 1 pause
