#!/usr/bin/env bash
# 인증 근거자료 웹 바인더: 업그레이드 (Linux/systemd, 설계서 §7)
# 배포 파일을 새 릴리스로 바꾼다: 실행 엔진(runtime/), server/ web/ node_modules/ packaging/ docs/ 와 루트의 package.json,
# config.example.json, 시작 스크립트, 설명서(README.md, 처음 읽어주세요.txt), 고지(NOTICE, LICENSE, THIRD_PARTY_LICENSES.txt).
# 실행 엔진도 함께 바꿔야 새 node_modules 의 네이티브 모듈(better-sqlite3)과 짝이 맞는다. config.json 과 data/ 는 그대로 둔다.
#
# 안전장치 (upgrade.ps1 과 같다)
# - zip 의 구성, config.json, DB 파일의 위치는 서비스를 멈추기 전에 확인한다. 이상하면 아무것도 바꾸지 않는다.
# - 자료 폴더가 바꾸는 폴더(server/ 등)나 백업 폴더와 겹치면 거절하고 옮기는 방법을 알려 준다.
# - 서비스가 멈춘 것을 확인한 뒤에만 파일을 바꾼다. 멈춘 뒤에도 같은 포트에서 답하는 서버(손으로 켠 start-linux.sh)가 있으면
#   바꾸지 않는다.
# - 바꾸기 전의 파일과 DB(data/app.db)는 설치 루트의 _upgrade_backup_<시각>/ 에 남긴다.
# - 파일을 바꾸다 실패하면 이전 파일로 되돌리고 이전 버전으로 서비스를 다시 켠다.
# - 도중에 접속이 끊기거나 서버가 꺼졌으면 되돌리기 명령을 실행하면 된다(옮길 항목을 백업 폴더의 기록에 먼저 적어 둔다). 되돌리기 전에는
#   그 위에 다시 올리지 않는다.
# - 새 버전이 /api/health 에 응답하지 않으면 실패(종료 코드 1)로 끝내고 되돌리는 명령을 알려 준다.
#   응답은 이 앱이 ok 로, 설치한 버전으로 답했는지까지 본다(포트는 서버와 같은 규칙: 서비스의 PORT 환경변수 > config.json).
# - 되돌리기는 백업의 파일을 복사해 쓰므로 백업이 그대로 남는다(같은 백업으로 다시 되돌려도 된다). 백업에 핵심 파일이
#   빠져 있거나 자료 폴더가 업그레이드할 때와 다르면 서비스를 멈추기 전에 거절한다(WIN-01: 예전에는 두 번째 되돌리기가 설치 파일만 지웠다).
#   되돌리기 직전의 DB 는 지우지 않고 백업 폴더의 data-before-rollback-<시각>/ 에 남긴다(업그레이드 뒤에 입력한 내용).
#
# 사용법(이 스크립트는 packaging/ 폴더도 바꾸므로 설치 폴더 밖에서 절대 경로로 부른다):
#   sudo bash /opt/qaevidence/packaging/upgrade.sh /opt/qaevidence /path/to/새릴리스.zip
# 되돌리기(업그레이드가 남긴 백업 폴더로):
#   sudo bash /opt/qaevidence/packaging/upgrade.sh --rollback /opt/qaevidence /opt/qaevidence/_upgrade_backup_20261014-093000
# 서비스 이름, 실행 계정이 다르면 QAE_SERVICE, QAE_USER 로 지정한다(기본 qaevidence). 새 버전의 응답을 기다리는 최대 초는
# QAE_HEALTH_TIMEOUT(기본 180, 처음 켜는 서버는 1~3분 걸릴 수 있다).
set -euo pipefail

SERVICE="${QAE_SERVICE:-qaevidence}"
SERVICE_USER="${QAE_USER:-qaevidence}"
HEALTH_TIMEOUT="${QAE_HEALTH_TIMEOUT:-180}"
# 새 릴리스로 바꾸는 항목 (release.mjs 가 zip 루트에 두는 것. 이 릴리스에 없는 항목은 건너뛴다)
ITEMS=(runtime server web node_modules packaging docs package.json config.example.json start-windows.bat start-linux.sh
  "관리자 비밀번호 다시 만들기.bat" reset-admin-password.sh
  README.md "처음 읽어주세요.txt" NOTICE LICENSE THIRD_PARTY_LICENSES.txt)
# 백업 폴더에 남기는 기록. 한 줄에 하나씩, 옮기기 전에 먼저 적는다. 한 항목의 줄이 여럿이면 마지막 줄이 지금 상태다
#   data-dir=<자료 폴더>  그때의 자료 폴더(링크를 따라간 경로)
#   moving=<항목>         옮기려는 중: 어디에 있는지는 설치 폴더와 백업을 다 봐야 안다
#   kept=<항목>           백업에 있다(data 는 DB 사본)
#   new=<항목>            이전 버전에는 없던 것
#   complete=<버전>       모두 바꿨다
#   rolling-back=<시각>   되돌리기를 시작했다. rolled-back=<시각>: 마쳤다
JOURNAL="upgrade-journal.txt"
# 1.7.1 까지의 목록: 다 바꾼 뒤에 항목 이름만 적었다
OLD_LIST="upgrade-items.txt"
# 설치본이면 늘 있는 항목: 백업에 이것이 없으면 되돌릴 수 없는 백업이다(이미 써 버렸거나 손상)
CORE_ITEMS=(server web node_modules package.json)
# 새 릴리스에 꼭 있어야 하는 것: 하나라도 빠진 zip 으로 바꾸면 서버가 뜨지 못하거나 화면만 옛것으로 남는다
RELEASE_FILES=(runtime/node server/package.json server/src/index.ts web/dist/index.html node_modules/better-sqlite3 node_modules/tsx package.json)
DB_FILES=(app.db app.db-wal app.db-shm)

# 되돌리는 명령을 알려 줄 때 쓰는 이 스크립트의 절대 경로
SCRIPT_PATH="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"

MODE="upgrade"
if [ "${1:-}" = "--rollback" ]; then
  MODE="rollback"
  shift
fi
INSTALL_ROOT="${1:?설치 루트 경로를 지정하세요(예: /opt/qaevidence)}"
INSTALL_ROOT="$(cd "${INSTALL_ROOT}" && pwd)"

# config.json 을 읽을 실행 엔진. 도중에 끊긴 업그레이드에서는 설치 폴더의 것이 백업으로 옮겨졌거나 반쪽만 복사됐을 수 있어 돌려 보고 고른다
engine() {
  local n
  for n in "${INSTALL_ROOT}/runtime/node" "${BACKUP:-}/runtime/node"; do
    if [ -x "${n}" ] && "${n}" -e 0 >/dev/null 2>&1; then printf '%s' "${n}"; return 0; fi
  done
  command -v node || { echo "config.json 을 읽을 실행 엔진(runtime/node)을 찾지 못했습니다: ${INSTALL_ROOT}" >&2; return 1; }
}

# config.json 의 값 하나(그 이름이 없으면 빈 값). 규칙은 서버(config.ts)와 같다: UTF-8 의 JSON 객체(메모장이 붙인 BOM 은 뗀다),
# dataDir 은 비어 있지 않은 글자. 파일이 있는데 읽지 못하면 실패로 끝낸다: 기본 폴더로 짚으면 다른 DB 를 사본으로 남긴다
config_value() {
  local cfg="${INSTALL_ROOT}/config.json" node
  [ -e "${cfg}" ] || return 0
  node="$(engine)" || return 1
  "${node}" -e '
    const [file, key] = process.argv.slice(1);
    try {
      const c = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(require("fs").readFileSync(file)));
      if (c === null || typeof c !== "object" || Array.isArray(c)) throw new Error("{ } 로 묶은 설정이 아닙니다");
      const v = c[key];
      if (key === "dataDir" && v !== undefined && (typeof v !== "string" || !v.trim() || /[\u0000-\u001f\u007f]/.test(v))) throw new Error("dataDir 값이 올바르지 않습니다");
      if (v != null) process.stdout.write(String(v));
    } catch (e) {
      console.error(`config.json 을 읽지 못했습니다. 형식과 읽기 권한(sudo)을 확인하고 다시 실행하세요. 설치 폴더는 바꾸지 않았습니다: ${e.message}`);
      process.exit(1);
    }' "${cfg}" "$1"
}

data_dir() {
  local d
  d="$(config_value dataDir)" || return 1
  [ -n "${d}" ] || d="./data"
  case "${d}" in
    /*) printf '%s' "${d}" ;;
    *) printf '%s/%s' "${INSTALL_ROOT}" "${d#./}" ;;
  esac
}

# 한 폴더가 다른 폴더와 같거나 그 안에 있는가(어느 쪽이 안이든)
nested() {
  case "${1%/}/" in "${2%/}/"*) return 0 ;; esac
  case "${2%/}/" in "${1%/}/"*) return 0 ;; esac
  return 1
}

# 자료 폴더와 겹치는, 이 스크립트가 바꾸거나 치우는 곳(배포 항목, _upgrade_ 로 시작하는 폴더, 되돌릴 백업)의 경로를 낸다. 없으면 실패.
# 링크로 이어 둔 폴더도 잡도록 적힌 경로와 링크를 따라간 경로를 모두 견준다
overlap() {
  local at root t
  for at in "$(cd "${DATA_DIR}" && pwd)" "$(cd -P "${DATA_DIR}" && pwd -P)"; do
    for root in "${INSTALL_ROOT}" "$(cd -P "${INSTALL_ROOT}" && pwd -P)"; do
      case "${at}" in "${root}/_upgrade_"*) printf '%s' "${at}"; return 0 ;; esac
      for t in "${ITEMS[@]}"; do
        if nested "${at}" "${root}/${t}"; then printf '%s' "${root}/${t}"; return 0; fi
      done
    done
    if [ -n "${BACKUP:-}" ] && nested "${at}" "$(cd -P "${BACKUP}" && pwd -P)"; then printf '%s' "${BACKUP}"; return 0; fi
  done
  return 1
}

# 자료 폴더가 바꾸는 곳과 겹치면 옮기는 방법을 알리고 실패한다: 이대로 하면 자료가 배포 파일과 함께 백업으로 옮겨져 새 버전이 빈 DB 로
# 뜨고, 되돌리면 그 뒤에 입력한 내용까지 지워진다
check_data_dir() {
  local real hit root before step n=2 to="${INSTALL_ROOT}/data"
  if ! real="$(cd -P "${DATA_DIR}" 2>/dev/null && pwd -P)"; then
    echo "자료 폴더를 찾지 못했습니다: ${DATA_DIR}. config.json 의 dataDir, sudo 로 실행했는지 확인하세요. 설치 폴더는 바꾸지 않았습니다." >&2
    return 1
  fi
  hit="$(overlap)" || return 0
  # 이미 있는 폴더로 옮기라고 하면 mv 는 그 안에 넣고, 새 설정은 그 폴더에 있던 다른 자료를 가리킨다: 비어 있는 이름을 찾는다
  [ ! -e "${to}" ] || to="${INSTALL_ROOT}-data"
  while [ -e "${to}" ] || [ -e "${to}-after-upgrade" ]; do to="${INSTALL_ROOT}-data-${n}" n=$((n + 1)); done
  # 배포 파일과 섞여 있을 수 있는 폴더(설치 폴더 자체 등)는 통째로 옮기게 하지 않는다
  step="새 폴더를 만들고(sudo install -d -o ${SERVICE_USER} -g ${SERVICE_USER} -m 700 \"${to}\") 자료만 그리로 옮깁니다(없는 것은 건너뜀): app.db, app.db-wal, app.db-shm, files, backups, session-secret.txt, initial-admin-password.txt"
  root="$(cd -P "${INSTALL_ROOT}" && pwd -P)"
  case "${real}" in
    "${root}"/*/*)
      step="자료 폴더를 옮깁니다: sudo mv \"${real}\" \"${to}\""
      # 1.7.1 까지의 스크립트로 이미 올린 곳: 그때까지의 자료는 되돌릴 백업에 묻혀 있고, 지금 폴더는 새 버전이 새로 만든 것이다
      before="${BACKUP:-}${real#"${root}"}"
      if [ -n "${BACKUP:-}" ] && [ -f "${before}/app.db" ]; then
        step="업그레이드한 뒤의 자료를 따로 둡니다: sudo mv \"${real}\" \"${to}-after-upgrade\"
     업그레이드 전의 자료는 배포 파일과 함께 백업으로 옮겨져 있습니다. 꺼내 옵니다(새 버전에서도 그대로 보입니다): sudo mv \"${before}\" \"${to}\""
      fi
      ;;
  esac
  {
    echo "자료 폴더가 업그레이드로 바꾸거나 치우는 곳과 겹쳐서 멈췄습니다. 이대로 하면 자료가 함께 옮겨지거나 지워집니다. 설치 폴더는 바꾸지 않았습니다."
    echo "  자료 폴더: ${real}"
    echo "  겹치는 곳: ${hit}"
    echo "아래 순서로 자료를 옮긴 뒤 다시 실행하세요."
    echo "  1) 서비스를 멈춥니다: sudo systemctl stop ${SERVICE}"
    echo "  2) ${step}"
    echo "  3) ${INSTALL_ROOT}/config.json 의 dataDir 을 바꿉니다: \"dataDir\": \"${to}\""
    echo "  4) 서비스를 켜서 자료가 보이는지 확인합니다: sudo systemctl start ${SERVICE}"
  } >&2
  return 1
}

stop_service() {
  local was_active=0 url
  if systemctl is-active --quiet "${SERVICE}"; then was_active=1; fi
  echo "[업그레이드] 서비스 중지: ${SERVICE}"
  systemctl stop "${SERVICE}"
  # stop 은 멈출 때까지 기다린다. 그래도 돌고 있으면 파일을 바꾸지 않는다
  if systemctl is-active --quiet "${SERVICE}"; then
    echo "[업그레이드] 서비스가 멈추지 않았습니다. 파일은 바꾸지 않았습니다." >&2
    exit 1
  fi
  # 손으로 켠 서버가 남아 있으면 파일과 DB 를 계속 쓴다: 그 밑에서 바꾸면 DB 사본이 어긋나고 새 버전은 포트를 얻지 못한다(WIN-10)
  url="http://127.0.0.1:$(service_port)/api/health"
  if health_ok "${url}" ""; then
    if [ "${was_active}" = 1 ]; then systemctl start "${SERVICE}" || true; fi
    echo "[업그레이드] 서비스를 멈췄는데도 ${url} 에서 웹 바인더가 답합니다. 손으로 켠 start-linux.sh 를 끈 뒤 다시 실행하세요. 설치 폴더는 바꾸지 않았습니다." >&2
    exit 1
  fi
}

# 소유권 정리. 하지 못해도(실행 계정 이름이 다름) 서비스는 켠다: 멈춘 채 끝내지 않는다
fix_owner() {
  chown -R "${SERVICE_USER}:${SERVICE_USER}" "${INSTALL_ROOT}" ||
    echo "소유권을 ${SERVICE_USER} 로 바꾸지 못했습니다. 실행 계정이 다르면 QAE_USER 로 지정하세요." >&2
}

# 기록 한 줄을 적고 디스크에까지 쓴다: 서버가 갑자기 꺼져도 옮긴 것보다 기록이 먼저 남는다
note() {
  printf '%s\n' "$1" >> "${BACKUP}/${JOURNAL}" && { sync -f "${BACKUP}/${JOURNAL}" 2>/dev/null || sync; }
}

rollback_command() {
  printf 'sudo bash "%s" --rollback "%s" "%s"' "${SCRIPT_PATH}" "${INSTALL_ROOT}" "$1"
}

# 거절: 이유를 알리고 끝낸다(서비스를 멈추기 전에만 쓴다)
refuse() {
  printf '%s\n' "$@" "설치 폴더는 바꾸지 않았습니다." >&2
  exit 1
}

# 이 스크립트가 바꾸는 항목인가 (백업의 기록에 다른 것이 있으면 지우지 않는다)
is_item() {
  local i
  for i in "${ITEMS[@]}"; do [ "${i}" = "$1" ] && return 0; done
  return 1
}

# 서비스가 듣는 포트: 서버(config.ts)와 같은 규칙. 유닛의 Environment=PORT=... 가 config.json 의 port 보다 우선, 둘 다 없으면 8080
service_port() {
  local p
  p="$(systemctl show --property=Environment --value "${SERVICE}" 2>/dev/null | tr ' ' '\n' | sed -n 's/^PORT=\([0-9][0-9]*\)$/\1/p' | tail -n1)" || p=""
  case "${p}" in '' | *[!0-9]*) p="$(config_value port)" ;; esac
  case "${p}" in '' | *[!0-9]*) p=8080 ;; esac
  if [ "${#p}" -gt 5 ] || [ "${p}" -lt 1 ] || [ "${p}" -gt 65535 ]; then p=8080; fi
  printf '%s' "${p}"
}

# 설치된 서버의 버전: 서버가 /api/health 에 내는 server/package.json 의 version (모르면 빈 문자열)
installed_version() {
  sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${INSTALL_ROOT}/server/package.json" 2>/dev/null | head -n1
}

# /api/health 가 이 앱의 응답({"ok":true,"version":...})을 기대한 버전으로 돌려주는가. HTTP 200 만 보면 같은 포트의
# 다른 프로그램이나 아직 남은 이전 버전도 성공으로 볼 수 있다(WIN-02). health_ok <주소> <버전(빈 값이면 버전은 안 봄)>
health_ok() {
  local body
  if command -v curl >/dev/null 2>&1; then
    body="$(curl -fsS -m 5 "$1" 2>/dev/null)" || return 1
  elif [ -x "${INSTALL_ROOT}/runtime/node" ]; then
    body="$("${INSTALL_ROOT}/runtime/node" -e 'fetch(process.argv[1], { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status))))).then((t) => process.stdout.write(t), () => process.exit(1))' "$1" 2>/dev/null)" || return 1
  else
    return 1
  fi
  case "${body}" in *'"ok":true'*) ;; *) return 1 ;; esac
  [ -z "$2" ] || case "${body}" in *"\"version\":\"$2\""*) ;; *) return 1 ;; esac
}

# 서비스를 켜고 /api/health 가 이 앱의 응답을 설치한 버전으로 돌려줄 때까지 기다린다
start_and_wait() {
  local port url want waited=0
  systemctl start "${SERVICE}" || return 1
  port="$(service_port)"
  want="$(installed_version)"
  url="http://127.0.0.1:${port}/api/health"
  echo "[확인] ${url} 에서 버전 ${want} 의 응답을 기다립니다(최대 ${HEALTH_TIMEOUT}초)"
  while [ "${waited}" -lt "${HEALTH_TIMEOUT}" ]; do
    if health_ok "${url}" "${want}"; then return 0; fi
    sleep 2
    waited=$((waited + 2))
  done
  return 1
}

# 지금의 DB 는 KEEP_DB 로 옮기고, 백업의 업그레이드 직전 사본을 그 자리에 복사한다
restore_db() {
  local f
  mkdir -p "${KEEP_DB}" || return 1
  for f in "${DB_FILES[@]}"; do
    [ ! -e "${DATA_DIR}/${f}" ] || mv "${DATA_DIR}/${f}" "${KEEP_DB}/${f}" || return 1
  done
  for f in "${DB_FILES[@]}"; do
    [ ! -e "${BACKUP}/data/${f}" ] || cp -a "${BACKUP}/data/${f}" "${DATA_DIR}/${f}" || return 1
  done
}

if [ "${MODE}" = "rollback" ]; then
  # ── 되돌리기 ──────────────────────────────────────────────────────────────
  BACKUP="${2:?되돌릴 백업 폴더(_upgrade_backup_<시각>)를 지정하세요}"
  BACKUP="$(cd "${BACKUP}" && pwd)"
  if [ ! -f "${BACKUP}/${JOURNAL}" ]; then
    [ -f "${BACKUP}/${OLD_LIST}" ] || refuse "업그레이드 백업 폴더가 아닙니다(${JOURNAL} 없음): ${BACKUP}"
    JOURNAL="${OLD_LIST}"
  fi
  DATA_DIR="$(data_dir)" || exit 1
  check_data_dir || exit 1

  # 서비스를 멈추기 전에 기록을 읽고 백업을 확인한다(WIN-01). 기록에는 이 스크립트가 바꾸는 항목만 있어야 한다(지울 대상이므로)
  RECORDED="" COMPLETE="" ROLLED_BACK="" ENTRIES=()
  while IFS= read -r line || [ -n "${line}" ]; do
    line="${line%$'\r'}"
    case "${line}" in
      '') continue ;;
      data-dir=*) RECORDED="${line#*=}"; continue ;;
      complete=*) COMPLETE=1; continue ;;
      rolling-back=*) continue ;;
      rolled-back=*) ROLLED_BACK=1; continue ;;
      moving=* | kept=* | new=*) ;;
      *)
        # 1.7.1 까지의 목록. 백업에 없는 것은 그때 새로 생긴 파일이지만, 실행 엔진과 핵심 항목은 백업에 있어야 한다
        COMPLETE=1
        case " runtime ${CORE_ITEMS[*]} " in
          *" ${line} "*) line="kept=${line}" ;;
          *) if [ -e "${BACKUP}/${line}" ]; then line="kept=${line}"; else line="new=${line}"; fi ;;
        esac
        ;;
    esac
    if [ "${line}" != "kept=data" ] && ! is_item "${line#*=}"; then
      refuse "백업의 기록(${JOURNAL})에 모르는 항목이 있어 되돌리지 않습니다: ${line#*=}"
    fi
    ENTRIES+=("${line}")
  done < "${BACKUP}/${JOURNAL}"
  if [ "${#ENTRIES[@]}" -eq 0 ] || [ "${ENTRIES[*]}" = "kept=data" ]; then
    refuse "이 백업의 기록(${JOURNAL})에는 되돌릴 항목이 없습니다: ${BACKUP}" \
      "파일을 바꾸기 전에 끊긴 업그레이드라면 되돌릴 것이 없으니 서비스만 켜면 됩니다: sudo systemctl start ${SERVICE}"
  fi
  if [ -n "${ROLLED_BACK}" ] && [ -z "${COMPLETE}" ]; then
    refuse "끊긴 업그레이드를 되돌리는 데 이미 쓴 백업이라 다시 쓰지 않습니다(지금 설치본과 짝이 맞지 않을 수 있음): ${BACKUP}"
  fi

  RESTORE=() # 백업의 것으로 되돌릴 항목
  REMOVE=()  # 이전 버전에 없던 항목
  FOUND=()   # 옮기다 끊겼는데 백업에 온전히 있는 항목
  MISSING=() # 백업에 있어야 하는데 없는 것
  UNCLEAR=() # 어느 쪽이 온전한지 알 수 없는 것
  UNLISTED=() # 끊긴 업그레이드의 백업에 있는데 기록에는 없는 것
  for item in "${ITEMS[@]}"; do
    state="" place=""
    for line in "${ENTRIES[@]}"; do if [ "${line#*=}" = "${item}" ]; then state="${line%%=*}"; fi; done
    if [ -e "${INSTALL_ROOT}/${item}" ]; then place="installed"; fi
    if [ -e "${BACKUP}/${item}" ]; then place="${place}backup"; fi
    case "${state}:${place}" in
      kept:*backup) RESTORE+=("${item}") ;;
      kept:*) MISSING+=("${item}") ;;
      new:*) REMOVE+=("${item}") ;;
      moving:backup) RESTORE+=("${item}") FOUND+=("${item}") ;;
      moving:installed) ;; # 옮기기 전에 끊겼다: 하나뿐인 원본이니 그대로 둔다
      moving:*) UNCLEAR+=("${item}") ;;
      # 적히지 않은 항목. 옮기기 전에 적으므로 끊긴 업그레이드의 백업에 있을 수 없고, 끝까지 바꾼 백업의 기록에는 핵심 항목이 모두 있어야 한다
      :*backup) if [ -n "${COMPLETE}" ]; then case " ${CORE_ITEMS[*]} " in *" ${item} "*) MISSING+=("${item}") ;; esac; else UNLISTED+=("${item}"); fi ;;
      *) case "${COMPLETE} ${CORE_ITEMS[*]} " in 1*" ${item} "*) MISSING+=("${item}") ;; esac ;;
    esac
  done
  DB_KEPT="${COMPLETE}"
  for line in "${ENTRIES[@]}"; do [ "${line}" != "kept=data" ] || DB_KEPT=1; done
  # 크기가 0 인 사본을 되돌리면 서버가 새 DB 를 만들어 문항이 하나도 없는 채로 켜진다
  if [ -n "${DB_KEPT}" ] && [ ! -s "${BACKUP}/data/app.db" ]; then MISSING+=("data/app.db"); fi
  if [ "${#MISSING[@]}" -gt 0 ]; then
    refuse "이 백업에는 되돌릴 파일이 남아 있지 않습니다(없음: ${MISSING[*]}). 이미 되돌리는 데 쓴 백업일 수 있습니다: ${BACKUP}"
  fi
  if [ "${#UNCLEAR[@]}" -gt 0 ]; then
    refuse "옮기다 끊긴 항목이 설치 폴더와 백업 두 곳에 다 있거나 아무 데도 없어 어느 것이 온전한지 알 수 없습니다: ${UNCLEAR[*]}" \
      "온전하지 않은 쪽을 지우지 말고 이름을 바꿔 둔 뒤 다시 실행하세요. 백업: ${BACKUP}"
  fi
  if [ "${#UNLISTED[@]}" -gt 0 ]; then
    refuse "백업의 기록(${JOURNAL})이 끝까지 남아 있지 않아 되돌리지 않습니다(백업에 있는데 기록에 없음: ${UNLISTED[*]}). 이대로 하면 파일 일부만 이전 버전이 됩니다." \
      "되돌리려면 서비스를 멈추고, 아래 백업 폴더에 있는 것(data 는 빼고)으로 설치 폴더의 같은 이름을 바꿔 넣은 뒤, 자료 폴더의 app.db 를 백업의 data/app.db 로 바꿔 넣으세요(지금 것은 지우지 말고 옮겨 둡니다):" "  ${BACKUP}"
  fi

  # 업그레이드 직전의 DB 사본은 그때의 자료 폴더에만 되돌린다: 폴더가 바뀌었으면 다른 자료의 DB 를 덮어쓴다
  NOW_DATA="$(cd -P "${DATA_DIR}" && pwd -P)"
  if [ "${RECORDED}" != "${NOW_DATA}" ]; then
    CONFIRM="  echo \"data-dir=${NOW_DATA}\" | sudo tee -a \"${BACKUP}/${JOURNAL}\""
    if [ -z "${RECORDED}" ]; then
      refuse "이 백업에는 자료 폴더의 기록이 없어 멈췄습니다(1.7.1 이하의 스크립트가 남긴 백업). DB 사본을 되돌려 놓을 곳이 맞는지 확인이 필요합니다." \
        "  지금의 자료 폴더: ${NOW_DATA}" \
        "업그레이드할 때의 자료가 이 폴더에 있으면(그대로 뒀거나 폴더째 옮겼으면) 아래 명령으로 적어 넣은 뒤 다시 실행하세요." "${CONFIRM}"
    fi
    refuse "업그레이드할 때와 지금의 자료 폴더가 달라 멈췄습니다. 이대로 되돌리면 다른 자료의 DB 를 덮어쓸 수 있습니다." \
      "  업그레이드할 때: ${RECORDED}" "  지금: ${NOW_DATA}" \
      "- config.json 의 dataDir 을 잘못 바꾼 것이면, 업그레이드할 때의 폴더로 고친 뒤 다시 실행하세요." \
      "- 자료 폴더를 지금 폴더로 옮긴 것이면, 아래 명령으로 적어 넣은 뒤 다시 실행하세요." "${CONFIRM}"
  fi

  # 되돌리기는 복사하므로 이 뒤로는 두 곳에 다 있게 된다: 백업의 것이 원본임을 적어 둬야 도중에 끊겨도 다시 할 수 있다
  for item in ${FOUND[@]+"${FOUND[@]}"}; do
    note "kept=${item}" || refuse "백업 폴더에 기록을 남기지 못했습니다: ${BACKUP}"
  done

  stop_service
  note "rolling-back=$(date +%Y%m%d-%H%M%S)" || true
  echo "[되돌리기] 배포 파일을 백업의 것으로 되돌립니다: ${BACKUP}"
  [ -n "${COMPLETE}" ] || echo "[되돌리기] 끝까지 바꾸지 못하고 끊긴 업그레이드입니다. 옮긴 항목만 되돌립니다."
  for item in ${REMOVE[@]+"${REMOVE[@]}"} ${RESTORE[@]+"${RESTORE[@]}"}; do
    # 옮기지 않고 복사한다: 백업이 그대로 남아 중간에 실패해도 같은 명령을 다시 실행하면 된다
    if ! { rm -rf "${INSTALL_ROOT:?}/${item}" && { [ ! -e "${BACKUP}/${item}" ] || cp -a "${BACKUP}/${item}" "${INSTALL_ROOT}/${item}"; }; }; then
      echo "[되돌리기] ${item} 을(를) 되돌리다 멈췄습니다. 백업은 그대로 있으니 원인을 없앤 뒤 같은 명령을 다시 실행하세요(서비스는 멈춘 상태)." >&2
      exit 1
    fi
  done
  # DB 는 업그레이드 직전 사본으로 (새 버전이 마이그레이션으로 바꿨을 수 있다). 지금 것은 WAL 까지 백업 폴더로 옮겨 둔다(WIN-06)
  if [ -n "${DB_KEPT}" ]; then
    KEEP_DB="${BACKUP}/data-before-rollback-$(date +%Y%m%d-%H%M%S)"
    if ! restore_db; then
      echo "[되돌리기] DB 를 되돌리다 멈췄습니다. 되돌리기 직전의 DB 는 ${KEEP_DB} 에, 업그레이드 직전 사본은 ${BACKUP}/data 에 있습니다. 원인을 없앤 뒤 같은 명령을 다시 실행하세요(서비스는 멈춘 상태)." >&2
      exit 1
    fi
    echo "[되돌리기] DB를 업그레이드 직전 사본으로 되돌렸습니다"
    echo "  되돌리기 직전의 DB(업그레이드 뒤에 입력한 내용 포함)는 지우지 않고 남겼습니다: ${KEEP_DB}"
  else
    echo "[되돌리기] 이 백업에는 DB 사본이 없어 DB 는 지금 것을 그대로 둡니다"
  fi
  note "rolled-back=$(date +%Y%m%d-%H%M%S)" || true
  fix_owner
  echo "[되돌리기] 서비스 시작"
  if start_and_wait; then
    echo "[되돌리기] 완료. 이전 버전이 응답합니다."
    exit 0
  fi
  echo "[되돌리기] 이전 버전이 응답하지 않습니다. journalctl -u ${SERVICE} -e 명령으로 확인하세요." >&2
  exit 1
fi

# ── 업그레이드 ────────────────────────────────────────────────────────────────
RELEASE_ZIP="${2:?새 릴리스 zip 경로를 지정하세요}"

# 도중에 끊긴 설치 폴더에는 두 버전의 파일이 섞여 있다: 그 위에 올리면 섞인 것이 이전 버전의 백업으로 남는다
for dir in "${INSTALL_ROOT}"/_upgrade_backup_*; do
  used="끊긴 뒤에 웹 바인더를 켜서 자료를 입력해 왔으면 되돌리지 말고, 이 백업 폴더를 설치 폴더 밖으로 옮긴 뒤 다시 실행하세요: ${dir}"
  f="${dir}/${JOURNAL}"
  [ -f "${f}" ] || f="${dir}/${OLD_LIST}"
  if [ -f "${f}" ]; then
    case "$(grep -E '^(moving|new|complete|rolling-back|rolled-back)=' "${f}" | tail -n1)" in
      moving=* | new=* | rolling-back=*)
        refuse "앞선 업그레이드나 되돌리기가 도중에 끊긴 설치 폴더입니다. 먼저 아래 명령으로 되돌린 뒤 다시 실행하세요(DB 도 그 업그레이드 직전으로 돌아갑니다):" \
          "  $(rollback_command "${dir}")" "${used}" ;;
    esac
  elif [ -e "${dir}/runtime" ] || [ -e "${dir}/server" ]; then
    # 1.7.1 까지의 스크립트는 다 바꾼 뒤에야 목록을 적었다: 배포 파일만 있고 목록이 없으면 도중에 끊긴 것이다
    refuse "앞선 업그레이드가 도중에 끊긴 설치 폴더입니다. 아래 백업 폴더에 있는 것(data 는 빼고)으로 설치 폴더의 같은 이름을 바꿔 넣은 뒤 다시 실행하세요:" "  ${dir}" "${used}"
  fi
done
for item in "${CORE_ITEMS[@]}"; do
  [ -e "${INSTALL_ROOT}/${item}" ] || refuse "설치 폴더에 ${item} 이(가) 없습니다: ${INSTALL_ROOT}"
done

# DB 를 찾지 못하면 멈춘다: 새 버전은 처음 켤 때 DB 구조를 바꾸므로 사본 없이는 되돌릴 수 없다(WIN-07)
DATA_DIR="$(data_dir)" || exit 1
if [ ! -f "${DATA_DIR}/app.db" ]; then
  echo "DB 파일을 찾지 못했습니다: ${DATA_DIR}/app.db. config.json 의 dataDir, sudo 로 실행했는지 확인하세요. 설치 폴더는 바꾸지 않았습니다." >&2
  exit 1
fi
check_data_dir || exit 1

# 1) 새 릴리스를 임시 폴더에 풀고 구성을 확인한다 (설치 폴더는 아직 건드리지 않는다)
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT
echo "[업그레이드] 압축 해제: ${RELEASE_ZIP}"
# -UU: zip 의 한글 이름에는 UTF-8 표시가 있다. 로캘이 UTF-8 이 아닌 셸(LANG 없음)에서는 unzip 이 그 이름을 #Uxxxx 로 바꿔
# 풀어서 처음 읽어주세요.txt 가 말없이 빠진다. -UU 는 표시를 보지 않고 든 이름 그대로 푼다(LNX-08).
unzip -q -UU "${RELEASE_ZIP}" -d "${TMP}"
SRC="$(find "${TMP}" -maxdepth 1 -mindepth 1 -type d | head -n1)"
LACK=()
for f in "${RELEASE_FILES[@]}"; do [ -e "${SRC}/${f}" ] || LACK+=("${f}"); done
if [ -z "${SRC}" ] || [ "${#LACK[@]}" -gt 0 ]; then
  echo "릴리스 zip의 구성이 예상과 다릅니다(없음: ${LACK[*]-}). 이 서버의 운영체제용 릴리스 zip 인지 확인하세요. 설치 폴더는 바꾸지 않았습니다: ${RELEASE_ZIP}" >&2
  exit 1
fi

# 2) 서비스 중지 (돌고 있는 실행 엔진 밑에서 파일을 바꾸지 않는다)
stop_service

# 3) 바꾸기 전의 DB 사본. 다 복사한 뒤에 제 이름(data)을 준다: 끊긴 사본으로 되돌리지 않게
BACKUP="${INSTALL_ROOT}/_upgrade_backup_$(date +%Y%m%d-%H%M%S)"
copy_db() {
  local f
  mkdir -p "${BACKUP}/data-copying" || return 1
  note "data-dir=$(cd -P "${DATA_DIR}" && pwd -P)" || return 1
  for f in "${DB_FILES[@]}"; do
    [ ! -e "${DATA_DIR}/${f}" ] || cp -a "${DATA_DIR}/${f}" "${BACKUP}/data-copying/${f}" || return 1
  done
  mv "${BACKUP}/data-copying" "${BACKUP}/data" && note "kept=data"
}

# 4) 배포 파일 바꾸기: 이전 것은 백업 폴더로 옮기고 새 것을 복사한다. 실패하면 되돌리고 이전 버전으로 다시 켠다.
#    옮기기 전에 먼저 적고, 옮긴 뒤에 다시 적는다: 어디에서 끊겨도 되돌리기가 이전 파일을 찾는다(WIN-08)
echo "[업그레이드] 배포 파일 교체 (config.json, data/는 그대로). 이전 파일과 DB 사본을 남기는 곳: ${BACKUP}"
MOVED=()
COPIED=()
replace_items() {
  local item
  for item in "${ITEMS[@]}"; do
    [ -e "${SRC}/${item}" ] || continue
    if [ -e "${INSTALL_ROOT}/${item}" ]; then
      note "moving=${item}" && mv "${INSTALL_ROOT}/${item}" "${BACKUP}/${item}" || return 1
      MOVED+=("${item}")
      note "kept=${item}" || return 1
    else
      note "new=${item}" || return 1
    fi
    COPIED+=("${item}")
    cp -a "${SRC}/${item}" "${INSTALL_ROOT}/${item}" || return 1
  done
}
undo_items() {
  local item
  # 빈 배열도 set -u 에 걸리지 않게 (bash 4.3 이하)
  for item in ${COPIED[@]+"${COPIED[@]}"}; do rm -rf "${INSTALL_ROOT:?}/${item}" || return 1; done
  for item in ${MOVED[@]+"${MOVED[@]}"}; do
    note "moving=${item}" || true
    mv "${BACKUP}/${item}" "${INSTALL_ROOT}/${item}" || return 1
  done
  # 다른 디스크로 옮기는 mv 는 복사한 뒤 지운다: 그러다 실패했으면 백업에 반쪽이 남아 있다
  for item in "${ITEMS[@]}"; do [ ! -e "${BACKUP}/${item}" ] || return 1; done
  rm -f "${BACKUP}/${JOURNAL}" # 이 백업에는 이제 되돌릴 파일이 없다
}
if ! { copy_db && replace_items && note "complete=$(installed_version)"; }; then
  echo "[업그레이드] 파일을 바꾸다 실패했습니다. 이전 파일로 되돌리고 이전 버전으로 다시 켭니다" >&2
  if ! undo_items; then
    echo "[업그레이드] 이전 파일로 다 되돌리지 못했습니다(서비스는 멈춘 상태). 원인을 없앤 뒤 아래 명령으로 되돌리세요:" >&2
    echo "  $(rollback_command "${BACKUP}")" >&2
    exit 1
  fi
  systemctl start "${SERVICE}" || true
  exit 1
fi

echo "[업그레이드] 소유권 정리"
fix_owner

# 5) 새 버전 시작과 응답 확인 (기동 때 DB 마이그레이션이 자동으로 적용된다)
echo "[업그레이드] 서비스 시작 (시작할 때 데이터베이스 구조를 새 버전에 맞게 자동으로 바꿉니다)"
if start_and_wait; then
  echo "[업그레이드] 완료. 새 버전이 응답합니다. config.json과 data/는 그대로입니다."
  echo "  이전 파일과 업그레이드 직전 DB 사본: ${BACKUP} (새 버전을 확인한 뒤 지워도 됩니다)"
  exit 0
fi
systemctl --no-pager --lines=10 status "${SERVICE}" || true
echo "[업그레이드] 새 버전이 ${HEALTH_TIMEOUT}초 안에 응답하지 않습니다. journalctl -u ${SERVICE} -e 명령으로 확인하세요." >&2
echo "  이전 버전으로 되돌리려면(설치 폴더 밖에서): $(rollback_command "${BACKUP}")" >&2
exit 1
