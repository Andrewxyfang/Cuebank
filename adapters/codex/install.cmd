@echo off
cd /d "%~dp0"
node "%~dp0install.mjs"
set "result=%errorlevel%"
pause
exit /b %result%
