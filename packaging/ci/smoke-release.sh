#!/usr/bin/env bash
# 릴리스 zip 기동 시험 (Linux, macOS). release.yml 의 'Smoke test release zip (Linux)' 단계가 부르고, 로컬에서도 돌릴 수 있다.
#
#   bash packaging/ci/smoke-release.sh <zip 경로> [작업 폴더의 부모] [포트]
#   예: bash packaging/ci/smoke-release.sh dist/cert-web-binder-1.7.2-linux-x64.zip "$RUNNER_TEMP" 18080
#
# 하는 일: 공백과 한글이 든 임시 폴더에 zip 을 풀고 동봉한 실행 엔진으로 띄운다(start-linux.sh). /api/health 를 90초까지
# 기다려 버전이 package.json 과 같은지 보고, 관리자 비밀번호를 만들고 두 번째 설정이 거부되는지 확인한다. 로그인해 비밀번호를 바꾼 뒤
# 읽기 API(/api/me, /api/admin/status)를 부르고 서버를 멈춘다. 실패하면 서버 로그를 찍고 1 로 끝난다.
# 빌드 도구라 zip 의 packaging/ 사본에는 넣지 않는다(release.mjs 가 ci/ 를 뺀다).
set -euo pipefail

ZIP=${1:?사용법: smoke-release.sh <zip 경로> [작업 폴더의 부모] [포트]}
PARENT=${2:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}}
PORT=${3:-18080}
REPO_ROOT=$(cd "$(dirname "$0")/../.." && pwd)
VERSION=$(node -p 'require(process.argv[1]).version' "$REPO_ROOT/package.json")

WORK="$PARENT/설치 시험 폴더 (smoke $$)"
LOG="$PARENT/smoke-server-$$.log"
JAR="$PARENT/smoke-cookies-$$.txt"
BASE="http://127.0.0.1:$PORT"
PID=""

finish() {
  local rc=$?
  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
  fi
  rm -f "$JAR"
  if [ "$rc" -ne 0 ]; then
    echo "----- 서버 로그 ($LOG) -----"
    sed -E 's/smoke-[a-f0-9]+|[A-Z2-9]{4}-[A-Z2-9]{4}/[숨김]/g' "$LOG" 2>/dev/null || echo "(로그 없음)"
    echo "----- 끝 (압축을 푼 폴더는 남겨 둠: $WORK) -----"
  else
    rm -rf "$WORK" "$LOG"
  fi
  exit "$rc"
}
trap finish EXIT
fail() {
  echo "::error::smoke: $*"
  exit 1
}
# JSON 의 한 값(점으로 이은 경로)을 문자열로. 없으면 빈 문자열
json() {
  node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{let v;try{v=process.argv[1].split(".").reduce((o,k)=>(o==null?o:o[k]),JSON.parse(s))}catch{}process.stdout.write(v===undefined||v===null?"":String(v))})' "$1"
}
api() { # api <METHOD> <경로> [JSON 본문]
  if [ $# -ge 3 ]; then
    printf '%s' "$3" | curl -fsS --max-time 15 -X "$1" -b "$JAR" -c "$JAR" -H 'Content-Type: application/json' --data-binary @- "$BASE$2"
  else
    curl -fsS --max-time 15 -X "$1" -b "$JAR" -c "$JAR" "$BASE$2"
  fi
}

# 1) 공백과 한글이 든 경로에 압축 풀기
rm -rf "$WORK"
mkdir -p "$WORK"
# -UU: 러너의 로캘이 UTF-8 이 아니어도 한글 이름을 든 그대로 푼다(없으면 #Uxxxx 로 바뀐다. upgrade.sh 와 같은 옵션)
unzip -q -UU "$ZIP" -d "$WORK"
ROOT="$WORK/$(basename "$ZIP" .zip)"
[ -d "$ROOT" ] || fail "압축을 푼 폴더가 없습니다: $ROOT"
[ -f "$ROOT/처음 읽어주세요.txt" ] || fail "한글 이름 파일(처음 읽어주세요.txt)이 제 이름으로 풀리지 않았습니다"
for f in LICENSE NOTICE THIRD_PARTY_LICENSES.txt runtime/NODE_LICENSE.txt start-linux.sh reset-admin-password.sh; do
  [ -s "$ROOT/$f" ] || fail "zip 에 $f 가 없습니다"
done
[ -x "$ROOT/reset-admin-password.sh" ] || fail "reset-admin-password.sh 파일에 실행 권한이 없습니다"
for f in data config.json; do
  [ ! -e "$ROOT/$f" ] || fail "zip 에 $f 가 들어 있습니다(설치마다 새로 만들어야 함)"
done

# 2) 동봉한 실행 엔진으로 시작하고 /api/health 를 90초까지 기다린다
echo "[smoke] $ROOT 에서 시작 (PORT=$PORT, 기대 버전 $VERSION)"
(cd "$ROOT" && unset ADMIN_INITIAL_PASSWORD && PORT="$PORT" exec sh ./start-linux.sh) >"$LOG" 2>&1 &
PID=$!
BODY=""
deadline=$((SECONDS + 90))
while [ "$SECONDS" -lt "$deadline" ]; do
  if BODY=$(curl -fsS --max-time 2 "$BASE/api/health" 2>/dev/null); then break; fi
  BODY=""
  kill -0 "$PID" 2>/dev/null || fail "서버가 /api/health 에 답하기 전에 끝났습니다"
  sleep 1
done
[ -n "$BODY" ] || fail "/api/health 가 90초 안에 답하지 않았습니다"
[ "$(printf '%s' "$BODY" | json ok)" = "true" ] || fail "/api/health 가 ok 가 아닙니다: $BODY"
GOT=$(printf '%s' "$BODY" | json version)
[ "$GOT" = "$VERSION" ] || fail "/api/health 의 버전 $GOT 이 package.json 의 $VERSION 과 다릅니다"
echo "[smoke] /api/health 응답: v$GOT"
grep -q '이 서버에는 브라우저가 없어도 됩니다' "$LOG" || fail "start-linux.sh 의 시작 안내가 로그에 없습니다"

# 3) 첫 설정과 자동 로그인, 두 번째 설정 거부, 로그인, 비밀번호 변경, 읽기 API
PW_FILE="$ROOT/data/initial-admin-password.txt"
CODE_FILE="$ROOT/data/setup-code.txt"
[ ! -e "$PW_FILE" ] || fail "초기 비밀번호 파일이 생겼습니다"
[ -s "$CODE_FILE" ] || fail "설치 번호 파일이 없거나 비어 있습니다"
R=$(api GET /api/me) || fail "/api/me 를 읽지 못했습니다"
[ "$(printf '%s' "$R" | json settings.needsSetup)" = "true" ] || fail "첫 설정이 필요하다는 응답이 없습니다"
[ "$(printf '%s' "$R" | json settings.setupLocal)" = "true" ] || fail "서버 PC에서 보낸 요청으로 확인되지 않았습니다"
PW="smoke-$(node -p "require('node:crypto').randomBytes(16).toString('hex')")"
NEW_PW="smoke-$(node -p "require('node:crypto').randomBytes(16).toString('hex')")"
api POST /api/auth/setup "{\"password\":\"$PW\"}" >/dev/null || fail "관리자 비밀번호를 만들지 못했습니다"
[ ! -e "$CODE_FILE" ] && [ ! -e "$PW_FILE" ] || fail "첫 설정 뒤에 설치 번호나 초기 비밀번호 파일이 남아 있습니다"
R=$(api GET /api/me) || fail "/api/me 를 읽지 못했습니다"
[ "$(printf '%s' "$R" | json user.username)" = "admin" ] || fail "첫 설정 뒤 관리자로 로그인되지 않았습니다"
[ "$(printf '%s' "$R" | json settings.needsSetup)" = "false" ] || fail "첫 설정이 끝나지 않았습니다"
STATUS=$(printf '{"password":"%s"}' "$NEW_PW" | curl -sS --max-time 15 -o /dev/null -w '%{http_code}' \
  -H 'Content-Type: application/json' --data-binary @- "$BASE/api/auth/setup")
[ "$STATUS" = "409" ] || fail "두 번째 설정 응답이 409가 아닙니다: $STATUS"
LOGIN_BODY="{\"username\":\"admin\",\"password\":\"$PW\"}"
CHANGE_BODY="{\"currentPassword\":\"$PW\",\"newPassword\":\"$NEW_PW\"}"
R=$(api POST /api/auth/login "$LOGIN_BODY") || fail "직접 만든 비밀번호로 로그인하지 못했습니다"
[ "$(printf '%s' "$R" | json user.username)" = "admin" ] || fail "로그인 응답에 admin 이 없습니다"
api POST /api/auth/change-password "$CHANGE_BODY" >/dev/null || fail "비밀번호를 바꾸지 못했습니다"
R=$(api GET /api/me) || fail "/api/me 를 읽지 못했습니다"
[ "$(printf '%s' "$R" | json user.username)" = "admin" ] || fail "비밀번호를 바꾼 뒤 로그인이 유지되지 않았습니다"
api GET /api/admin/status >/dev/null || fail "/api/admin/status 를 읽지 못했습니다"
[ ! -e "$PW_FILE" ] || fail "비밀번호를 바꿨는데 초기 비밀번호 파일이 남아 있습니다"

# 4) 멈춘다(SIGTERM 뒤 10초 안에 끝나야 한다)
kill "$PID"
for _ in $(seq 1 20); do
  kill -0 "$PID" 2>/dev/null || break
  sleep 0.5
done
kill -0 "$PID" 2>/dev/null && fail "서버가 SIGTERM 뒤 10초 안에 끝나지 않았습니다"
wait "$PID" 2>/dev/null || true
PID=""
echo "[smoke] 통과: v$VERSION, 공백과 한글 경로, 첫 설정, 두 번째 설정 거부, 로그인, 비밀번호 변경, /api/me, /api/admin/status, 종료"
