@echo off
setlocal
title DRobotExam - Cloudflare Tunnel 3100
cd /d "%~dp0"
node scripts\data-quick-tunnel.mjs
if errorlevel 1 pause
