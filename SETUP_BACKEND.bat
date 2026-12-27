@echo off
setlocal
cd /d "%~dp0backend"
if not exist ".venv\Scripts\python.exe" py -3.12 -m venv .venv
if errorlevel 1 (
  echo Could not create the backend virtual environment. Install Python 3.12.
  pause
  exit /b 1
)
.venv\Scripts\python.exe -m pip install --upgrade pip
.venv\Scripts\python.exe -m pip install -r requirements.txt
if errorlevel 1 pause
