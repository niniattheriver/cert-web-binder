// 보충 코드는 다른 모듈보다 먼저 실행되어야 한다(import는 적힌 순서대로 실행된다).
import './polyfills';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import { AuthProvider } from './auth';
import UnsavedDraftNotice from './components/UnsavedDraftNotice';
import './styles.css';

// index.html의 브라우저 확인 스크립트가 이 표시를 본다. 페이지를 다 불러온 뒤에도 표시가 없으면 이 화면 코드를
// 실행하지 못한 것(버전이 너무 낮은 브라우저 등)이라 하얀 화면 대신 안내를 띄운다.
(window as Window & { __binderBooted?: boolean }).__binderBooted = true;

// StrictMode 미사용: react-pdf-highlighter-extended가 pdf.js 페이지 DOM에 명령형으로
// 하이라이트 레이어를 부착하는데, StrictMode의 이중 마운트가 레이어를 중복 생성함
// (하이라이트가 두 겹으로 렌더). 프로덕션 동작에는 영향 없음.
ReactDOM.createRoot(document.getElementById('root')!).render(
  <BrowserRouter>
    <AuthProvider>
      <App />
      {/* 문항 화면을 떠난 뒤 저장하지 못한 입력 알림(v1.7.2) */}
      <UnsavedDraftNotice />
    </AuthProvider>
  </BrowserRouter>,
);
