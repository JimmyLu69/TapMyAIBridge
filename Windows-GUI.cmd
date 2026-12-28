@echo off
setlocal
if /i "%~1"=="pair" goto pair
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0Windows-GUI.ps1"
exit /b %errorlevel%

:pair
call Install-Windows.cmd pair
set "result=%errorlevel%"
pause
exit /b %result%
