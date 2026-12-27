@echo off
setlocal
cd /d "%~dp0frontend"
if not exist "node_modules" (
  echo Installing frontend dependencies. This needs internet access the first time...
  npm install
  if errorlevel 1 (
    echo Frontend dependency installation failed. See the error above.
    pause
    exit /b 1
  )
)
npm run dev
