# 인증 근거자료 웹 바인더 — Docker 이미지 (설계서 §7: 2순위/선택 경로)
#
# Docker는 기본 배포 경로가 아니다(서버 OS 미상 + 비개발자 유지보수). 컨테이너를 선호하는
# 조직을 위한 참고용이다. 기본 경로는 systemd(packaging/qaevidence.service) / WinSW.
#
# 빌드:  docker build -f packaging/Dockerfile -t qaevidence .
#        (빌드 컨텍스트 = 저장소 루트. .dockerignore 는 필요한 것만 넣는 목록이고, 아래 COPY 도 앱 파일만 골라 복사한다.
#         실데이터와 로컬 메모가 이미지에 들어가지 않게 하려는 것이다)
# 실행:  docker run -d --name qaevidence -p 8080:8080 -v qaevidence-data:/app/data qaevidence
#        (data/ 는 명명 볼륨으로 분리 — 컨테이너 교체가 상태를 건드리지 않음)
# 내부망 전제: 런타임 인터넷/CDN 접근 없음. pdf.js cMaps/standard_fonts 는 이미지 안에 포함.

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
# 시간대: 문서 버전 이름의 날짜, 내보내기와 백업 파일 이름, 매일 03:00 자동 백업이 이 시간대를 따른다. 컨테이너 기본값은
# UTC 라 9시간 어긋나므로 한국 시간으로 둔다(LNX-04). 다른 시간대를 쓰려면 이 줄을 바꾸거나 docker run -e TZ=... 로 덮어쓴다.
# Node 가 시간대 자료를 내장하고 있어 tzdata 패키지는 없어도 된다
ENV TZ=Asia/Seoul

# 의존성 먼저 (레이어 캐시). NODE_ENV=production 이면 npm ci 가 devDependency 를 생략하므로
# --include=dev 로 강제한다 — 웹 빌드(typescript·vite)와 런타임(tsx) 모두 devDependency 에 있다.
COPY package.json package-lock.json ./
COPY server/package.json server/package.json
COPY web/package.json web/package.json
RUN npm ci --include=dev

# 앱 파일만 골라 복사한 뒤 웹 빌드(cmaps/standard_fonts → web/dist/pdfjs). COPY . . 는 .dockerignore 에서 빠진 로컬 파일까지
# 이미지에 넣을 수 있어 쓰지 않는다. 설명서와 라이선스 고지는 이미지 안에도 둔다
COPY server/ server/
# 배포 zip 과 같은 연습용 예시 4부, 인용 위치, 글꼴 라이선스만 담는다(.dockerignore 의 허용 목록).
COPY seed/demo-pdfs/*.pdf seed/demo-anchors.json seed/fonts/OFL.txt server/practice/
COPY web/ web/
COPY README.md NOTICE LICENSE ./
RUN npm run build -w web

EXPOSE 8080
VOLUME ["/app/data"]

# 헬스체크(내부 API)
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:8080/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--import", "tsx", "server/src/index.ts"]
