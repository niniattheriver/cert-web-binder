@echo off
chcp 949 >nul 2>nul
rem =====================================================================
rem  우수검사실 신임인증 웹 바인더 - 서버 PC에서 관리자 비밀번호 다시 만들기
rem  자동 실행은 --user 아이디 --password-stdin 옵션으로 새 비밀번호 한 줄을 표준 입력으로 받는다.
rem =====================================================================
setlocal
cd /d "%~dp0" 2>nul || goto incomplete
if not exist "server\src\reset-admin-password.ts" goto incomplete
if not exist "node_modules\tsx\package.json" goto incomplete
set "NODE_EXE=%~dp0runtime\node.exe"
if exist "%NODE_EXE%" goto run
where node >nul 2>nul
if errorlevel 1 goto noengine
set "NODE_EXE=node"
goto run
:noengine
echo.
echo   실행 엔진(runtime\node.exe)을 찾지 못했습니다. zip 파일의 압축을 모두 풀어 주세요.
if "%~1"=="" pause
exit /b 1
:incomplete
echo.
echo   프로그램 파일을 찾지 못했습니다.
echo   zip 파일을 "모두 압축 풀기"로 이 PC에 전부 풀고 시작 파일이 있는 폴더에서 실행해 주세요.
if "%~1"=="" pause
exit /b 1
:run
set NODE_ENV=production
"%NODE_EXE%" --import tsx server/src/reset-admin-password.ts %*
set "RESULT=%ERRORLEVEL%"
if "%~1"=="" pause
exit /b %RESULT%
