#!/bin/sh
# 우수검사실 신임인증 웹 바인더: 서버 PC에서 관리자 비밀번호 다시 만들기
# 자동 실행은 --user 아이디 --password-stdin 옵션으로 새 비밀번호 한 줄을 표준 입력으로 받는다.
cd "$(dirname "$0")" || exit 1
if [ ! -f server/src/reset-admin-password.ts ] || [ ! -f node_modules/tsx/package.json ]; then
  echo "프로그램 파일을 찾지 못했습니다. 압축을 모두 풀고 시작 파일이 있는 폴더에서 실행해 주세요." >&2
  exit 1
fi
NODE_BIN="./runtime/node"
if [ ! -x "$NODE_BIN" ]; then
  if command -v node >/dev/null 2>&1; then
    NODE_BIN=node
  else
    echo "실행 엔진(runtime/node)을 찾지 못했습니다. zip 파일의 압축을 모두 풀어 주세요." >&2
    exit 1
  fi
fi
export NODE_ENV=production
exec "$NODE_BIN" --import tsx server/src/reset-admin-password.ts "$@"
