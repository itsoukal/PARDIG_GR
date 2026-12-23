@echo off
rem Starts the PARDIG app. Nothing has to be installed. On the first start on a computer, this unpacks the app's own Python
rem (52 MB) into %LOCALAPPDATA%\PARDIG_GR, outside the synced folder. That folder can be deleted at any time.
setlocal
title PARDIG rainfall for Greece
set "APP=%~dp0app"
set "RT=%LOCALAPPDATA%\PARDIG_GR\python-3.13.17"
if exist "%RT%\ready" goto run

echo Preparing the first start on this computer. This can take a minute.
mkdir "%RT%" 2>nul
copy /b /y "%APP%\runtime.zip" "%RT%\runtime.zip" >nul
if not exist "%RT%\runtime.zip" goto other
pushd "%RT%"
"%SystemRoot%\System32\tar.exe" -xf runtime.zip
if not errorlevel 1 echo ok>ready
del runtime.zip
popd
if not exist "%RT%\ready" goto other

:run
"%RT%\python.exe" "%APP%\app.py" %*
if "%errorlevel%"=="0" exit /b 0
if "%errorlevel%"=="1" goto stop

:other
echo The app's own Python does not work here. Looking for another Python with numpy.
set "PY="
python -c "import numpy" >nul 2>nul
if not errorlevel 1 set "PY=python"
py -3 -c "import numpy" >nul 2>nul
if not errorlevel 1 set "PY=py -3"
if not defined PY goto none
%PY% "%APP%\app.py" %*
goto stop

:none
echo None was found. If you have Miniforge or Anaconda, open its prompt and type:
echo   python "%APP%\app.py"

:stop
pause
