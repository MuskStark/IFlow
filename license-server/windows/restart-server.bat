@echo off
setlocal EnableExtensions
chcp 936 >nul
REM ================================================================
REM  iFlow 控制中心 - 重启服务（restart-server.bat）
REM
REM  双击运行：先停止服务（stop-server.bat），停止成功后再启动服务
REM  （start-server.bat）。本脚本负责统一弹一次 UAC 提权，然后以
REM  --no-elevate 内部参数调用同目录的两个脚本，避免每个脚本各自
REM  重复提权；停止失败时不再尝试启动。
REM ================================================================

REM ---- 自提权为管理员（与 setup-autostart.bat 相同方式）----
net session >nul 2>&1
if %errorlevel% equ 0 goto :elevated
echo 正在请求管理员权限（UAC 提权确认）...
powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
exit /b

:elevated
REM 提权重启后工作目录会变成 System32，必须回到脚本所在目录再操作
cd /d "%~dp0"
set "PORT=8443"

echo ============================================
echo   iFlow 控制中心 - 重启服务
echo ============================================
echo.
echo [1/2] 停止服务...
call "%~dp0stop-server.bat" --no-elevate
if not errorlevel 1 goto :do_start
echo.
echo [错误] 停止失败，已中止重启。请查看部署目录下的 license-server.log，
echo        或直接双击 stop-server.bat 查看详细错误。
goto :fail

:do_start
echo.
echo [2/2] 启动服务...
call "%~dp0start-server.bat" --no-elevate
if not errorlevel 1 goto :done
echo.
echo [错误] 启动失败。请查看部署目录下的 license-server.log，
echo        或直接双击 start-server.bat 查看详细错误。
goto :fail

:done
echo.
echo   [OK] iFlow 控制中心重启完成，监听端口 %PORT%。
echo        管理控制台：http://^<服务器IP^>:%PORT%/  （浏览器打开）
echo.
pause
exit /b 0

:fail
echo.
pause
exit /b 1
