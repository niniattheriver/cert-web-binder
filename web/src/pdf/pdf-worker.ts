/**
 * pdf.js worker 진입 파일: 보충 코드(../polyfills)를 먼저 실행한 뒤 pdf.js worker를 불러온다.
 *
 * worker는 화면과 따로 도는 스크립트라 main.tsx의 보충 코드가 닿지 않는다. pdf.js 4.10 worker도
 * Promise.withResolvers를 바로 쓰므로, 이 파일 없이 화면 쪽만 채우면 Chrome, Edge 118 이하에서 PDF가 여전히
 * 열리지 않는다. pdf.worker는 불러오기만 하면 스스로 메시지 처리기를 붙인다(WorkerMessageHandler의 static 블록).
 * PdfViewerPane이 이 파일을 `?worker&url`로 받아 pdf.js의 workerSrc로 넘긴다(CDN 금지, 같은 서버에서 제공).
 */
import '../polyfills';
import 'pdfjs-dist/build/pdf.worker.min.mjs';
