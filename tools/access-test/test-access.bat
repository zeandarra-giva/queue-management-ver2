@echo off
rem Scope QM: tests the live Access copy on this laptop, with made-up data only.
rem   test-access.bat -ShareDir "<team drive folder for the Access file>"
rem Without -ShareDir it uses this laptop's temp folder. It deletes its test files afterwards.
setlocal
title Scope QM: Access copy test
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0test-access.ps1" %*
echo.
pause
