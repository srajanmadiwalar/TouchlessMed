@echo off
setlocal
cd /d "%~dp0backend"
if not exist ".venv\Scripts\python.exe" (
  echo Creating Python virtual environment...
  py -3.12 -m venv .venv
  if errorlevel 1 (
    echo Could not create Python 3.12 environment. Install Python 3.12 and try again.
    pause
    exit /b 1
  )
  echo Installing backend requirements...
  .venv\Scripts\python.exe -m pip install --upgrade pip
  .venv\Scripts\python.exe -m pip install -r requirements.txt
  if errorlevel 1 (
    echo Backend dependency installation failed. See the error above.
    pause
    exit /b 1
  )
)
.venv\Scripts\python.exe -m uvicorn main:app --host 127.0.0.1 --port 8000
