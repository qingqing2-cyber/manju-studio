@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem ELECTRON_RUN_AS_NODE is set globally on this machine.
rem If not cleared, electron.exe runs as plain node and no window appears.
set ELECTRON_RUN_AS_NODE=

if not exist "node_modules\electron\dist\electron.exe" (
  echo [ERROR] electron.exe not found. Run: npm install
  pause
  exit /b 1
)

rem 2026-12-06 审计：这一行原来只找根目录的 snapshot.cmd —— 那个文件被
rem .gitignore 排除、不在仓库里，于是「自动备份」对任何克隆者都不存在，
rem 而且一声不响（if exist 判 false 就跳过）。现在先认 snapshot.cmd，
rem 没有再直接跑仓库里确实存在的 scripts\snapshot.mjs（用 electron 当 node）。
if exist "%~dp0snapshot.cmd" (
  start "" /b cmd /c ""%~dp0snapshot.cmd""
) else if exist "%~dp0scripts\snapshot.mjs" (
  start "" /b "node_modules\electron\dist\electron.exe" --run-as-node "scripts\snapshot.mjs"
)

start "" "node_modules\electron\dist\electron.exe" .
exit /b 0
