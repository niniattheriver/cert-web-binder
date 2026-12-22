// 옴니박스 문항번호 해석 테스트 (설계서 §4 — 4형식·부분입력·전각·비번호)
import { describe, expect, it } from 'vitest';
import { isDateLikeQuery, parseQuestionNoQuery } from './question-no.js';

describe('parseQuestionNoQuery', () => {
  // --- 4형식 ---
  it("점 구분 완전형 '50.210.420' → full", () => {
    expect(parseQuestionNoQuery('50.210.420')).toEqual({ kind: 'full', canonical: '50.210.420' });
  });

  it("구분자 없는 완전형 '50210420' → full", () => {
    expect(parseQuestionNoQuery('50210420')).toEqual({ kind: 'full', canonical: '50.210.420' });
  });

  it("점 구분 부분형 '210.420' → suffix", () => {
    expect(parseQuestionNoQuery('210.420')).toEqual({ kind: 'suffix', canonical: '210.420' });
  });

  it("구분자 없는 부분형 '210420' → suffix", () => {
    expect(parseQuestionNoQuery('210420')).toEqual({ kind: 'suffix', canonical: '210.420' });
  });

  // --- 전각·공백·구분자 혼용 ---
  it('전각 숫자·전각 마침표 입력 정규화', () => {
    expect(parseQuestionNoQuery('５０．２１０．４２０')).toEqual({
      kind: 'full',
      canonical: '50.210.420',
    });
  });

  it('공백 섞인 입력 허용', () => {
    expect(parseQuestionNoQuery(' 50 . 210 . 420 ')).toEqual({
      kind: 'full',
      canonical: '50.210.420',
    });
  });

  it("하이픈 구분자 '50-210-420' 허용", () => {
    expect(parseQuestionNoQuery('50-210-420')).toEqual({ kind: 'full', canonical: '50.210.420' });
  });

  // --- 비번호 문자열·모호한 자릿수 → null (FTS 경로) ---
  it('한글 검색어는 번호가 아님', () => {
    expect(parseQuestionNoQuery('개인정보 파기')).toBeNull();
  });

  it('숫자+문자 혼합은 번호가 아님', () => {
    expect(parseQuestionNoQuery('50조 210')).toBeNull();
  });

  it('자릿수가 6도 8도 아니면 null (5자리·7자리)', () => {
    expect(parseQuestionNoQuery('50210')).toBeNull();
    expect(parseQuestionNoQuery('5021042')).toBeNull();
  });

  it('빈 문자열·구분자만 있는 입력은 null', () => {
    expect(parseQuestionNoQuery('')).toBeNull();
    expect(parseQuestionNoQuery('...')).toBeNull();
  });

  // --- 영숫자 중간 그룹 (FIND-02: 파서의 문항번호 규칙과 맞춤) ---
  it("영숫자 중간 그룹 '90.A01.080', '90A01080', 소문자 '90a01080' → full", () => {
    for (const typed of ['90.A01.080', '90A01080', '90a01080', '９０Ａ０１０８０']) {
      expect(parseQuestionNoQuery(typed), typed).toEqual({ kind: 'full', canonical: '90.A01.080' });
    }
  });

  it("영숫자 뒷번호 'A01.080', 'A01080' → suffix", () => {
    expect(parseQuestionNoQuery('A01.080')).toEqual({ kind: 'suffix', canonical: 'A01.080' });
    expect(parseQuestionNoQuery('a01080')).toEqual({ kind: 'suffix', canonical: 'A01.080' });
  });

  it('숫자 없는 중간 그룹, 영문 낱말은 번호가 아님', () => {
    expect(parseQuestionNoQuery('ISO123')).toBeNull();
    expect(parseQuestionNoQuery('50ABC123')).toBeNull();
    expect(parseQuestionNoQuery('backup')).toBeNull();
    expect(parseQuestionNoQuery('5A010010')).toBeNull(); // 첫 그룹은 숫자 2자리
  });

  // --- 날짜 (V3-CYCLE-03): 구분자를 지우면 6자리, 8자리가 되지만 묶음 모양이 문항번호가 아니다 ---
  it('구분자가 번호의 묶음 경계에 있지 않으면 번호가 아님 (날짜)', () => {
    for (const typed of ['2026. 1. 1.', '2026.1.1', '2026.01.05', '2026. 01. 05.', '2026-01-01', '26.01.05', '２０２６．０１．０５']) {
      expect(parseQuestionNoQuery(typed), typed).toBeNull();
    }
  });

  it('구분자를 일부만 썼거나 앞뒤에 남겼어도 경계가 맞으면 번호', () => {
    for (const typed of ['50.210420', '50210.420', '50.210.420.', '50..210-420']) {
      expect(parseQuestionNoQuery(typed), typed).toEqual({ kind: 'full', canonical: '50.210.420' });
    }
    for (const typed of ['.210.420', '210-420.', '.210420']) {
      expect(parseQuestionNoQuery(typed), typed).toEqual({ kind: 'suffix', canonical: '210.420' });
    }
  });
});

describe('isDateLikeQuery', () => {
  it('구분자 없는 8자리가 연월일로 읽히면 참 (번호일 수도 있다: 그 번호의 문항이 없을 때만 날짜로 본다)', () => {
    for (const typed of ['20260101', ' 2026 0105 ', '19991231', '２０２６０１０５']) expect(isDateLikeQuery(typed), typed).toBe(true);
    for (const typed of ['50210420', '20261301', '20260132', '20260100', '20.260.101', '210420', '90A01080', '2026']) {
      expect(isDateLikeQuery(typed), typed).toBe(false);
    }
  });
});
