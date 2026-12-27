@echo off
rem Scope QM: checks whether this laptop can write an Access database with nothing installed.
rem Run it on the work laptop and paste the report back. It writes only a throwaway test file
rem in a temp folder (and in the folder given with -ShareDir) and deletes it again.
rem   probe-access.bat
rem   probe-access.bat -ShareDir "<team folder>\data"
setlocal
cd /d "%~dp0"
title Scope QM: Access check
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0probe-access.ps1" %*
echo.
pause
