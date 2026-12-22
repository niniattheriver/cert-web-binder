/**
 * 서버 시간대를 정하고(timezone.ts) 로그 줄 앞에 시각을 붙이는(g6 SR-10, log-time.ts) 부작용 모듈. index.ts 의 첫 import 로
 * 둔다: 다른 모듈이 로그를 남기거나 날짜를 계산하기 전에 끝나야 한다.
 */
import { installLogTimestamps } from './log-time.js';
import { installTimeZone } from './timezone.js';

installTimeZone();
installLogTimestamps();
