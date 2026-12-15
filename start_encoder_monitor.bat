@echo off
setlocal
pushd "%~dp0tools\encoder-monitor"
where py.exe >nul 2>nul
if not errorlevel 1 goto use_py
where python.exe >nul 2>nul
if not errorlevel 1 goto use_python
echo Python 3.10+ with tkinter is required. Install Python from python.org.
popd
pause
exit /b 1

:use_py
py.exe -3 encoder_monitor.py
goto finish

:use_python
python.exe encoder_monitor.py

:finish
set "RESULT=%ERRORLEVEL%"
popd
if not "%RESULT%"=="0" pause
exit /b %RESULT%
