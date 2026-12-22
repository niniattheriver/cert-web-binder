// Content-Disposition 의 filename* 은 RFC 8187(구 RFC 5987) attr-char 만 쓴다(WP-05).
// encodeURIComponent 는 ' ( ) * 를 그대로 두는데, Chrome, Edge 는 이 글자가 든 filename* 을 통째로 버리고
// 한글을 _ 로 바꾼 ASCII 폴백 이름으로 저장한다.
import { describe, expect, it } from 'vitest';
import { dispositionFor, encodeRfc8187Value } from './upload-util.js';

const ATTR_CHARS = /^(?:[A-Za-z0-9!#$&+\-.^_`|~]|%[0-9A-F]{2})+$/;

describe('dispositionFor', () => {
  for (const name of ["가상지침서 (개정) 'A'.pdf", "'26 정도관리 지침(개정).pdf", "한글'만.pdf", 'a*b (1).txt']) {
    it(`${name}: filename* 가 attr-char 만 쓰고 원래 이름으로 풀린다`, () => {
      const header = dispositionFor('attachment', name);
      const m = /^attachment; filename="[^"]*"; filename\*=UTF-8''(.+)$/.exec(header);
      expect(m).not.toBeNull();
      expect(m![1]).toMatch(ATTR_CHARS);
      expect(decodeURIComponent(m![1]!)).toBe(name);
    });
  }

  it('encodeRfc8187Value 는 encodeURIComponent 가 남기는 네 글자만 더 인코딩한다', () => {
    expect(encodeRfc8187Value("'()*")).toBe('%27%28%29%2A');
    expect(encodeRfc8187Value('정도관리 기록-v1_최종.pdf')).toBe(encodeURIComponent('정도관리 기록-v1_최종.pdf'));
  });
});
