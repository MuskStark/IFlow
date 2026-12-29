@echo off
setlocal EnableExtensions
chcp 936 >nul
REM ================================================================
REM  iFlow 控制中心 - 停止服务（stop-server.bat）
REM
REM  双击运行：结束计划任务并停止 iflow-control-center-windows-amd64.exe。
REM  优先尝试正常关闭，最多等待 5 秒，超时才强制结束；结束后用
REM  http://127.0.0.1:8443/healthz 确认服务已下线。
REM
REM  本脚本只停止服务，不删除开机自启设置：计划任务 iFlowLicenseServer
REM  与防火墙规则均保留，下次开机或双击 start-server.bat 时服务会再次
REM  启动。数据文件（fleet.json、grants.jsonl、bans.jsonl、audit.jsonl、
REM  packages/、logs/、publishers/）一律不做任何改动。
REM
REM  内部约定：restart-server.bat / uninstall-autostart.bat 会以
REM  --no-elevate 参数调用本脚本（父脚本已完成提权），此时不再弹 UAC、
REM  不再在结尾暂停。直接双击运行时会先自提权为管理员。
REM ================================================================

set "NOPAUSE="
if /i "%~1"=="--no-elevate" set "NOPAUSE=1"

REM ---- 自提权为管理员（与 setup-autostart.bat 相同方式）----
net session >nul 2>&1
if %errorlevel% equ 0 goto :elevated
if defined NOPAUSE (
    echo [错误] 本脚本需要管理员权限。请直接双击运行 stop-server.bat，
    echo        或改由 restart-server.bat / uninstall-autostart.bat 调用。
    exit /b 1
)
echo 正在请求管理员权限（UAC 提权确认）...
powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
exit /b

:elevated
REM 提权重启后工作目录会变成 System32，必须回到脚本所在目录再操作
cd /d "%~dp0"
set "EXE=iflow-control-center-windows-amd64.exe"
set "TASKNAME=iFlowLicenseServer"
set "PORT=8443"

if defined NOPAUSE goto :stopping
echo ============================================
echo   iFlow 控制中心 - 停止服务
echo ============================================
echo.

:stopping
call :probe_running
if errorlevel 1 goto :already_down

echo [1/3] 结束计划任务 %TASKNAME% ...
schtasks /end /tn "%TASKNAME%" >nul 2>&1

echo [2/3] 尝试正常关闭进程 %EXE%（最多等待 5 秒）...
taskkill /im "%EXE%" >nul 2>&1
set /a WAITED=0
:grace_loop
call :probe_running
if errorlevel 1 goto :confirm_down
set /a WAITED+=1
if %WAITED% lss 5 (
    ping -n 2 127.0.0.1 >nul
    goto :grace_loop
)
echo        进程未响应正常关闭，强制结束...
taskkill /f /im "%EXE%" >nul 2>&1
ping -n 2 127.0.0.1 >nul

:confirm_down
echo [3/3] 确认服务已下线（http://127.0.0.1:%PORT%/healthz）...
call :probe_running
if errorlevel 1 goto :stopped

echo.
echo [错误] 服务进程仍在运行，停止失败。请查看部署目录下的 license-server.log
echo        排查原因，或手动执行：taskkill /f /im %EXE% 后重试；必要时重启服务器。
goto :fail

:stopped
echo.
echo   [OK] iFlow 控制中心已停止。
echo        开机自启设置已保留：下次开机自动运行，或双击 start-server.bat 立即启动。
echo        数据文件（fleet.json、grants.jsonl、bans.jsonl、audit.jsonl 等）未做任何改动。
if defined NOPAUSE exit /b 0
echo.
pause
exit /b 0

:already_down
echo   [OK] 服务当前未在运行（端口 %PORT% 无响应），无需停止。
if defined NOPAUSE exit /b 0
echo.
pause
exit /b 0

:fail
if defined NOPAUSE exit /b 1
echo.
pause
exit /b 1

REM ---- 探测服务是否在运行：返回 0 = 在运行，1 = 无响应 ----
:probe_running
powershell -NoProfile -Command "try { Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:%PORT%/healthz' -TimeoutSec 3 | Out-Null; exit 0 } catch { exit 1 }"
exit /b
