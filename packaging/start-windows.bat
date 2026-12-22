@echo off
chcp 949 >nul 2>nul
rem =====================================================================
rem  우수검사실 신임인증 웹 바인더 - 간단 실행 (더블클릭)
rem  실행 엔진(Node)이 runtime\ 폴더에 동봉되어 있어 별도 설치가 필요 없습니다.
rem  상시 운영(부팅 시 자동 시작)은 packaging\winsw 안내를 참고하세요.
rem =====================================================================
cd /d "%~dp0" 2>nul
if not exist "server\src\index.ts" goto incomplete
if not exist "node_modules\tsx\package.json" goto incomplete
set "NODE_EXE=%~dp0runtime\node.exe"
if exist "%NODE_EXE%" goto run
where node >nul 2>nul
if errorlevel 1 goto noengine
set "NODE_EXE=node"
goto run
:noengine
echo.
echo   실행 엔진을 찾지 못했습니다.
echo   zip 파일을 "모두 압축 풀기"로 전부 풀었는지 확인해 주세요.
echo   (runtime\node.exe 파일이 함께 풀려 있어야 합니다)
echo.
pause
exit /b 1
:incomplete
echo.
echo   프로그램 파일을 찾지 못했습니다.
echo   zip 파일을 "모두 압축 풀기"로 이 PC의 폴더(예: C:\qaevidence)에 전부 푼 뒤, 푼 폴더에서 실행해 주세요.
echo   압축 파일 안에서 바로 열거나 네트워크 폴더(\\로 시작하는 주소)에서 열면 실행되지 않습니다.
echo.
pause
exit /b 1
:run
set NODE_ENV=production
echo.
echo   웹 바인더를 시작합니다. 준비가 끝나면 브라우저가 자동으로 열립니다.
rem 주소를 여기서 고정해 찍지 않는다: 포트는 config.json 의 port 나 PORT 환경변수로 바뀌므로(WIN-02, WP-06)
rem 서버가 켜진 뒤 실제 주소를 찍는 "이 PC에서 열기" 줄을 보게 한다.
echo   접속 주소는 서버가 켜지면 아래 "이 PC에서 열기" 줄에 나옵니다.
echo   브라우저가 안 열리면 그 주소를 Chrome이나 Microsoft Edge 주소창에 직접 입력하세요.
echo.
echo   * 처음 실행하는 PC에서는 보안 검사 때문에 1~3분 걸릴 수 있습니다.
echo     화면이 늦게 떠도 고장이 아닙니다. 이 창을 닫지 말고 기다려 주세요.
echo   * 이 창을 닫으면 서버가 종료됩니다.
echo   * 이 창 안을 마우스로 누르면(글자가 선택되면) 서버가 멈춰 기다릴 수 있습니다. Esc 키를 누르면 다시 움직입니다.
echo   * 하얀 화면만 보이면 Internet Explorer로 열린 것입니다.
echo     Chrome이나 Microsoft Edge를 열고 "이 PC에서 열기" 주소를 입력하세요.
echo.
start "" /b "%NODE_EXE%" packaging\open-when-ready.mjs
"%NODE_EXE%" --import tsx server/src/index.ts
echo.
echo   서버가 종료되었습니다. 위에 오류 메시지가 보이면 그 내용을 전달해 주세요.
pause
