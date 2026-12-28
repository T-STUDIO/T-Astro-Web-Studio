@echo off
chcp 65001 >nul
setlocal EnableExtensions

REM T-Astro Web Studio - Windows セットアップスクリプト (アプリ本体)

set "SCRIPT_DIR=%~dp0"
cd /d "%SCRIPT_DIR%"

set "REQUIRED_NODE_MAJOR=20"
set "LAUNCHER_PATH=%SCRIPT_DIR%start-taws.bat"

echo ========================================
echo  T-Astro Web Studio Windows セットアップ
echo  作業フォルダ: %SCRIPT_DIR%
echo ========================================

if not exist "%SCRIPT_DIR%package.json" (
    echo [エラー] package.json が見つかりません。
    echo このスクリプトは T-Astro Web Studio のフォルダ直下に置いて実行してください。
    pause
    exit /b 1
)

call :check_node
if not errorlevel 1 goto node_ok

echo [情報] Node.js %REQUIRED_NODE_MAJOR% 以上が見つからないため、winget で導入します...
where winget >nul 2>&1
if errorlevel 1 goto no_winget

winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
if exist "C:\Program Files\nodejs\node.exe" set "PATH=C:\Program Files\nodejs;%PATH%"

call :check_node
if not errorlevel 1 goto node_ok

echo [案内] Node.js の導入処理を実行しましたが、反映に再起動が必要な場合があります。
echo このウィンドウを閉じて、もう一度 install-windows.bat を実行してください。
pause
exit /b 1

:no_winget
echo [エラー] winget が利用できません。
echo https://nodejs.org/ から Node.js LTS (%REQUIRED_NODE_MAJOR% 以上) をインストール後、再実行してください。
pause
exit /b 1

:node_ok
for /f "delims=" %%v in ('node -v') do set "NODE_VER=%%v"
for /f "delims=" %%v in ('npm -v') do set "NPM_VER=%%v"
echo [確認] Node.js %NODE_VER% / npm %NPM_VER% が利用可能です。

echo.
echo [1/3] npm 依存パッケージをインストールしています...
call npm install
if errorlevel 1 goto step_error

echo.
echo [2/3] アプリ本体をビルドしています...
call npm run build
if errorlevel 1 goto step_error

echo.
echo [3/3] 起動スクリプト (start-taws.bat) を作成しています...
(
    echo @echo off
    echo chcp 65001 ^>nul
    echo setlocal EnableExtensions
    echo cd /d "%%~dp0"
    echo set "NODE_ENV=production"
    echo if "%%PORT%%"=="" set "PORT=6002"
    echo echo T-Astro Web Studio を起動します...
    echo echo 接続先URL: http://localhost:%%PORT%%
    echo echo 停止する場合はこのウィンドウを閉じるか Ctrl+C を押してください。
    echo start "" /min cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:%%PORT%%"
    echo call npm run start
    echo pause
) > "%LAUNCHER_PATH%"

echo.
echo ========================================
echo  セットアップが完了しました
echo  起動方法: start-taws.bat をダブルクリック
echo  接続先URL: http://localhost:6002
echo ========================================
echo.

choice /c YN /n /m "今すぐ T-Astro Web Studio を起動しますか？ [Y/N]: "
if errorlevel 2 exit /b 0
call "%LAUNCHER_PATH%"
exit /b 0

:step_error
echo.
echo [エラー] セットアップ途中でエラーが発生しました。上のメッセージを確認してください。
pause
exit /b 1

:check_node
where node >nul 2>&1
if errorlevel 1 exit /b 1
where npm >nul 2>&1
if errorlevel 1 exit /b 1
set "NODE_MAJOR=0"
for /f "delims=" %%m in ('node -p "process.versions.node.split('.')[0]" 2^>nul') do set "NODE_MAJOR=%%m"
if %NODE_MAJOR% GEQ %REQUIRED_NODE_MAJOR% exit /b 0
exit /b 1
