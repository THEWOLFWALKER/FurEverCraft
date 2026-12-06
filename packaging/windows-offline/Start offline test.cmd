@echo off
setlocal
set "NODE_OPTIONS="
set "NODE_PATH="
set "NODE_EXTRA_CA_CERTS="
set "NODE_USE_ENV_PROXY="
if not exist "%~dp0node.exe" (
  echo NODE_MISSING: Extract all files from the verified Windows x64 ZIP first.
  pause
  exit /b 1
)
"%~dp0node.exe" "%~dp0launcher.mjs"
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" echo Offline check failed. See the fixed stage code above and logs if available.
pause
exit /b %RESULT%
