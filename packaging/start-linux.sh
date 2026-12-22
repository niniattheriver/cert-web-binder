#!/bin/sh
# 우수검사실 신임인증 웹 바인더: 간단 실행 (터미널에서: sh start-linux.sh)
# 실행 엔진(Node)이 runtime/ 에 동봉되어 있어 별도 설치가 필요 없습니다.
# 상시 운영(자동 시작)은 packaging/qaevidence.service 참고.
cd "$(dirname "$0")" || exit 1
NODE_BIN="./runtime/node"
if [ ! -x "$NODE_BIN" ]; then
  if command -v node >/dev/null 2>&1; then
    NODE_BIN=node
  else
    echo "실행 엔진(runtime/node)을 찾지 못했습니다. zip 파일을 전부 압축 해제했는지 확인하세요."
    exit 1
  fi
fi

# 이 서버에서 실행 엔진과 데이터베이스 모듈(better-sqlite3)이 도는지 먼저 본다(LNX-07).
# 동봉 실행 엔진은 glibc 2.28, 데이터베이스 모듈은 glibc 2.29 이상이 필요하다. 오래된 OS 에서는 로더 오류만
# 길게 나오므로, 필요한 조건과 이 서버의 glibc 버전, 원인 줄만 알리고 끝낸다.
cannot_run() { # cannot_run <무엇> <오류 출력>
  echo "이 서버에서 웹 바인더의 $1 실행할 수 없습니다."
  echo "  필요한 조건: Linux x64, glibc 2.29 이상 (예: Ubuntu 22.04, Debian 12, RHEL/Rocky 9 이상)."
  echo "  RHEL/Rocky 8 (glibc 2.28)과 CentOS 7 (glibc 2.17)에서는 실행되지 않습니다."
  echo "  이 서버의 glibc (ldd --version): $(ldd --version 2>&1 | head -n 1)"
  why="$(printf '%s\n' "$2" | grep -E 'Error|not found|No such file' | head -n 3)"
  [ -n "$why" ] || why="$(printf '%s\n' "$2" | sed '/^[[:space:]]*$/d' | head -n 3)"
  echo "  오류 내용:"
  printf '%s\n' "$why" | sed 's/^/    /'
  exit 1
}
if ! CHECK_OUT="$("$NODE_BIN" -e 0 2>&1)"; then
  cannot_run "실행 엔진(runtime/node)을" "$CHECK_OUT"
fi
if ! CHECK_OUT="$("$NODE_BIN" -e "new (require('better-sqlite3'))(':memory:').close()" 2>&1)"; then
  cannot_run "데이터베이스 모듈(better-sqlite3)을" "$CHECK_OUT"
fi

export NODE_ENV=production
# Linux 서버에는 보통 화면과 브라우저가 없다: 직원은 각자 PC 에서 이 서버의 주소로 접속한다(LNX-03)
echo "웹 바인더를 시작합니다. 이 서버에는 브라우저가 없어도 됩니다."
echo "직원은 각자 PC의 Chrome이나 Microsoft Edge에서 http://<이 서버의 IP 주소>:<포트>로 접속합니다."
echo "(주소는 서버가 켜지면 아래 '같은 내부망에서 열기' 줄에 나옵니다. 포트는 기본 8080이고 config.json의 port로 바꿉니다.)"
echo "(이 터미널을 닫으면 서버가 종료됩니다. 상시 운영: packaging/qaevidence.service)"
exec "$NODE_BIN" --import tsx server/src/index.ts
