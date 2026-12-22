@echo off
setlocal
cd /d "%~dp0"
if not exist "python\packages-ok.txt" (
  echo Run 1_setup.bat first.
  pause
  exit /b 1
)
call app\env.bat
python\python.exe -X utf8 app\server.py --check --models models --voices app\site\qwen\voices %* > check.log 2>&1
set "RC=%ERRORLEVEL%"
python\python.exe -X utf8 -c "print(open('check.log', encoding='utf-8', errors='replace').read())"
if not "%RC%"=="0" echo FAILED. Send check.log.
pause
exit /b %RC%
