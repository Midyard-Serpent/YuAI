@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 goto :no_node

node bin\launcher.js %*
if errorlevel 1 goto :launcher_err
exit /b 0

:no_node
echo [错误] 未检测到 Node.js，请先安装 Node.js (>= 20) 并加入 PATH。
pause
exit /b 1

:launcher_err
echo.
echo [YuAI] 启动器异常退出，请查看上方报错信息。
pause
exit /b 1
