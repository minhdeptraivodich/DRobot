@echo off
setlocal
pushd "%~dp0"
if exist ".tools\node-v22.23.3-win-x64\node.exe" set "PATH=%CD%\.tools\node-v22.23.3-win-x64;%PATH%"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20.19+ is required. See README.md.
  exit /b 1
)
call npm run dev:frontend
popd
