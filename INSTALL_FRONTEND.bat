@echo off
setlocal
cd /d "%~dp0frontend"
echo Installing TouchlessMed frontend dependencies...
npm install
if errorlevel 1 (
  echo Frontend dependency installation failed.
  pause
  exit /b 1
)
echo Checking the frontend build...
npm run build
if errorlevel 1 (
  echo Frontend build failed. See the error above.
  pause
  exit /b 1
)
echo.
echo Setup complete. Run START_FRONTEND.bat from the project root to launch TouchlessMed.
pause
