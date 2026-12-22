@echo off
setlocal
cd /d "%~dp0"
set "PYURL=https://www.python.org/ftp/python/3.13.17/python-3.13.17-embed-amd64.zip"
set "PYSHA=9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38"
if exist "python\python.exe" goto setup
echo [0/3] Python 3.13.17
"%SystemRoot%\System32\curl.exe" -L --fail --retry 3 -o python.zip "%PYURL%"
if errorlevel 1 goto fail
"%SystemRoot%\System32\certutil.exe" -hashfile python.zip SHA256 | "%SystemRoot%\System32\findstr.exe" /i "%PYSHA%" >nul
if errorlevel 1 (
  del python.zip
  echo python.zip is damaged. Run this file again.
  goto fail
)
mkdir python 2>nul
"%SystemRoot%\System32\tar.exe" -xf python.zip -C python
if errorlevel 1 goto fail
del python.zip
:setup
python\python.exe -X utf8 app\setup.py %*
if errorlevel 1 goto fail
echo.
echo Next: 3_check.bat, then 2_start.bat
pause
exit /b 0
:fail
echo.
echo FAILED. See the message above.
pause
exit /b 1
