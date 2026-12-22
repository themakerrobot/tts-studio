@echo off
setlocal
cd /d "%~dp0"
if not exist "python\packages-ok.txt" (
  echo Run 1_setup.bat first.
  pause
  exit /b 1
)
call app\env.bat
python\python.exe -X utf8 app\server.py --models models --voices app\site\qwen\voices --site app\site --open %*
pause
