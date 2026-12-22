/**
 * 저장된 그림을 화면이나 창을 열 때마다 서버에서 새로 받게 하는 표지. 그림 주소 끝에 붙이며, 서버는 읽지 않는다.
 *
 * 브라우저는 한 번 그린 그림을 기억해 두고, 새로고침하기 전에는 같은 주소의 그림을 서버에 묻지 않고 다시 쓴다(응답이
 * no-store 여도 같다). 주소가 늘 같으면 손상된 그림을 열어 본 뒤 저장된 파일을 되살려도, 다시 연 창에 손상된 그림이 나온다.
 * 표지는 그림마다가 아니라 화면이나 창마다 하나다: 그 안에 여러 번 나오는 같은 그림(슬라이드의 로고)은 한 번만 받는다.
 */
import { useState } from 'react';

export function newPictureMark(): string {
  return `o=${Date.now()}`;
}

/** 이 화면이나 창이 열려 있는 동안 그대로인 표지 */
export function usePictureMark(): string {
  const [mark] = useState(newPictureMark);
  return mark;
}
