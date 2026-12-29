@echo off
setlocal EnableExtensions
chcp 936 >nul
REM ================================================================
REM  iFlow 控制中心 - 启动服务（start-server.bat）
REM
REM  双击运行：通过计划任务 iFlowLicenseServer 以 SYSTEM 账户启动
REM  控制中心（与开机自启完全相同的方式），并轮询
REM  http://127.0.0.1:8443/healthz，最多等待 20 秒确认启动成功。
REM
REM  服务已在运行时直接提示并退出（不会重启）。
REM  从未执行过 setup-autostart.bat（没有计划任务）时，本脚本会提示
REM  先双击 setup-autostart.bat 完成安装。
REM
REM  内部约定：restart-server.bat 会以 --no-elevate 参数调用本脚本
REM  （父脚本已完成提权），此时不再弹 UAC、不再在结尾暂停。
REM ================================================================

set "NOPAUSE="
if /i "%~1"=="--no-elevate" set "NOPAUSE=1"

REM ---- 自提权为管理员（与 setup-autostart.bat 相同方式）----
net session >nul 2>&1
if %errorlevel% equ 0 goto :elevated
if defined NOPAUSE (
    echo [错误] 本脚本需要管理员权限。请直接双击运行 start-server.bat，
    echo        或改由 restart-server.bat 调用。
    exit /b 1
)
echo 正在请求管理员权限（UAC 提权确认）...
powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
exit /b

:elevated
REM 提权重启后工作目录会变成 System32，必须回到脚本所在目录再操作
cd /d "%~dp0"
set "TASKNAME=iFlowLicenseServer"
set "PORT=8443"

if defined NOPAUSE goto :check_running
echo ============================================
echo   iFlow 控制中心 - 启动服务
echo ============================================
echo.

:check_running
call :probe_running
if errorlevel 1 goto :check_task
echo   [OK] 服务已在运行，无需再次启动：http://127.0.0.1:%PORT%/
if defined NOPAUSE exit /b 0
echo.
pause
exit /b 0

:check_task
schtasks /query /tn "%TASKNAME%" >nul 2>&1
if not errorlevel 1 goto :start_it
echo [错误] 未找到计划任务 %TASKNAME%，说明本机尚未安装开机自启。
echo        请先把本脚本与 iflow-control-center-windows-amd64.exe 放在同一目录，
echo        双击运行 setup-autostart.bat 完成安装后再启动。
goto :fail

:start_it
echo [1/2] 通过计划任务 %TASKNAME% 启动（SYSTEM 账户，与开机自启一致）...
schtasks /run /tn "%TASKNAME%" >nul 2>&1
if not errorlevel 1 goto :wait_up
echo [错误] 计划任务启动失败。请确认 setup-autostart.bat 已成功执行过，
echo        并查看部署目录下的 license-server.log 排查原因。
goto :fail

:wait_up
echo [2/2] 等待服务就绪（最多 20 秒）：http://127.0.0.1:%PORT%/healthz
set /a WAITED=0
:wait_loop
call :probe_running
if not errorlevel 1 goto :started
<nul set /p "DOT=."
set /a WAITED+=1
if %WAITED% lss 20 (
    ping -n 2 127.0.0.1 >nul
    goto :wait_loop
)
echo.
echo.
echo [错误] 等待超时，服务未能在 20 秒内就绪。请查看部署目录下的
echo        license-server.log 排查原因（首次启动的一次性 admin 初始密码
echo        也打印在该日志末尾）。
goto :fail

:started
echo.
echo   [OK] iFlow 控制中心已启动，监听端口 %PORT%。
echo        管理控制台：http://^<服务器IP^>:%PORT%/  （浏览器打开）
echo        本机健康检查：http://127.0.0.1:%PORT%/healthz
echo        日志文件：部署目录下的 license-server.log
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
