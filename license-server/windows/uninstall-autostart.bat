@echo off
setlocal EnableExtensions
chcp 936 >nul
REM ================================================================
REM  iFlow 控制中心 - 卸载开机自启（uninstall-autostart.bat）
REM
REM  双击运行：先停止服务，再删除计划任务 iFlowLicenseServer、防火墙
REM  规则 "iFlow License 8443" 与启动包装 server-task.cmd。
REM
REM  绝不触碰数据与程序文件：fleet.json、grants.jsonl、bans.jsonl、
REM  audit.jsonl、packages/、logs/、publishers/、license-server.log、
REM  iflow-control-center-windows-amd64.exe 全部原样保留。今后如需
REM  恢复开机自启，重新双击 setup-autostart.bat 即可。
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
set "TASKNAME=iFlowLicenseServer"
set "PORT=8443"

echo ============================================
echo   iFlow 控制中心 - 卸载开机自启
echo ============================================
echo.
echo [1/4] 停止服务...
call "%~dp0stop-server.bat" --no-elevate

echo [2/4] 删除计划任务 %TASKNAME% ...
schtasks /delete /tn "%TASKNAME%" /f >nul 2>&1
if not errorlevel 1 goto :del_fw
echo        （计划任务不存在或删除失败，继续执行后续步骤）

:del_fw
echo [3/4] 删除防火墙规则 "iFlow License %PORT%" ...
netsh advfirewall firewall delete rule name="iFlow License %PORT%"

echo [4/4] 删除启动包装 server-task.cmd ...
if exist "%~dp0server-task.cmd" del /f /q "%~dp0server-task.cmd"

echo.
call :probe_running
if not errorlevel 1 goto :warn_running
echo   [OK] 服务已停止，开机自启已卸载：
echo        - 计划任务 %TASKNAME%：已删除（如原本就不存在则跳过）
echo        - 防火墙规则 "iFlow License %PORT%"：已删除
echo        - 启动包装 server-task.cmd：已删除
echo.
echo   以下文件与目录全部原样保留，未做任何改动：
echo        fleet.json / grants.jsonl / bans.jsonl / audit.jsonl
echo        packages/ / logs/ / publishers/ / license-server.log
echo        iflow-control-center-windows-amd64.exe
echo   今后如需恢复开机自启，双击 setup-autostart.bat 即可。
echo.
pause
exit /b 0

:warn_running
echo.
echo [警告] 服务进程仍在运行（停止步骤未成功）。自启设置已删除，当前进程
echo        会一直运行到本机重启为止；如需立即结束，请手动执行：
echo        taskkill /f /im iflow-control-center-windows-amd64.exe
echo        并查看部署目录下的 license-server.log 排查停止失败的原因。
echo.
pause
exit /b 1

REM ---- 探测服务是否在运行：返回 0 = 在运行，1 = 无响应 ----
:probe_running
powershell -NoProfile -Command "try { Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:%PORT%/healthz' -TimeoutSec 3 | Out-Null; exit 0 } catch { exit 1 }"
exit /b
