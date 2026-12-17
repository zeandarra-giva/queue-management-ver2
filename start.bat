@echo off
rem Scope QM: double-click to start your own copy. It opens in your browser at
rem http://127.0.0.1:8080 and only this computer can open it. The team shares the
rem data folder next to this file, so nobody has to keep their laptop on for the rest.
rem The app itself (page, scripts, server) is in app\; nothing in there needs opening.
setlocal
cd /d "%~dp0"
title Scope QM (close this window when you are done)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0app\server.ps1" %*
if errorlevel 1 (
  echo.
  echo Scope QM could not start. Check that the team folder is reachable, then try again.
  pause
)
