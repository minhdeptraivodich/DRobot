@echo off
setlocal
cd /d "%~dp0"
python GUI_thucte_web.py
if errorlevel 1 pause
