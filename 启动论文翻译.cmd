@echo off
setlocal
cd /d "%~dp0"
node.exe -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)" >nul 2>&1
if errorlevel 1 (
  echo Please install Node.js 22 or later.
  goto failed
)
if not exist "node_modules\next\dist\bin\next" (
  call npm ci
  if errorlevel 1 goto failed
)
if not exist ".next\BUILD_ID" (
  call npm run build
  if errorlevel 1 goto failed
)
node scripts\launch.mjs
if errorlevel 1 goto failed
exit /b 0
:failed
pause
exit /b 1
