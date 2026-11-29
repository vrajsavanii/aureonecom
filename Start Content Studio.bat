@echo off
setlocal
title Content Studio - Pixii automation
set "PROJECT=%~dp0"
rem Strip trailing backslash (batch quirk)
if "%PROJECT:~-1%"=="\" set "PROJECT=%PROJECT:~0,-1%"
set "PORT=4173"
set "URL=http://127.0.0.1:%PORT%/"

cd /d "%PROJECT%"
if errorlevel 1 (
  echo Could not open the project folder:
  echo   %PROJECT%
  pause
  exit /b 1
)

rem ---------------------------------------------------------------- already up?
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort %PORT% -State Listen -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }"
if not errorlevel 1 (
  echo Content Studio is already running. Opening %URL%
  start "" "%URL%"
  exit /b 0
)

rem ---------------------------------------------------------------- find bun
set "BUN="
for /f "delims=" %%i in ('where bun 2^>nul') do if not defined BUN set "BUN=%%i"
if not defined BUN if exist "%LOCALAPPDATA%\Programs\@codebufffreebuff-desktop\resources\bun\bun.exe" set "BUN=%LOCALAPPDATA%\Programs\@codebufffreebuff-desktop\resources\bun\bun.exe"
if not defined BUN if exist "%LOCALAPPDATA%\Programs\@codebufffreebuff-desktop\resources\bun\bun" set "BUN=%LOCALAPPDATA%\Programs\@codebufffreebuff-desktop\resources\bun\bun"
if not defined BUN if exist "%USERPROFILE%\.bun\bin\bun.exe" set "BUN=%USERPROFILE%\.bun\bin\bun.exe"
if not defined BUN (
  echo Bun was not found on this computer.
  echo Install it from https://bun.sh then double-click this file again.
  pause
  exit /b 1
)

rem ---------------------------------------------------------------- deps
if not exist "node_modules\playwright" (
  echo Installing dependencies, this runs only once...
  call "%BUN%" install
  if errorlevel 1 (
    echo Dependency install failed.
    pause
    exit /b 1
  )
)

rem ---------------------------------------------------------------- go
echo.
echo Starting Content Studio. Keep this window open while you use the tool.
echo Close this window (or press Ctrl+C) to stop it.
echo.
start "" /min powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 3; Start-Process '%URL%'"

call "%BUN%" run src/server.ts

echo.
echo Content Studio stopped.
pause
