-- 012_practice: 설치 때 넣은 예시만 구별한다. 기존 주기와 자료는 전부 기관 자료로 둔다.
ALTER TABLE cycle ADD COLUMN is_practice INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cycle ADD COLUMN deleted_at TEXT;
ALTER TABLE document ADD COLUMN is_practice INTEGER NOT NULL DEFAULT 0;

-- 011에서 숨긴 연결을 복원할 때 그동안 지운 근거자료의 연결은 되살리지 않는다.
DROP TRIGGER trg_question_evidence_deleted;
CREATE TRIGGER trg_question_evidence_deleted AFTER UPDATE OF deleted_at ON question
WHEN NEW.deleted_at IS NOT OLD.deleted_at BEGIN
  UPDATE question_passage SET deleted_at = NEW.deleted_at
   WHERE question_id = NEW.id AND deleted_at IS OLD.deleted_at
     AND (NEW.deleted_at IS NOT NULL OR EXISTS (
       SELECT 1 FROM passage WHERE id = question_passage.passage_id AND deleted_at IS NULL));
  UPDATE question_richdoc SET deleted_at = NEW.deleted_at
   WHERE question_id = NEW.id AND deleted_at IS OLD.deleted_at
     AND (NEW.deleted_at IS NOT NULL OR EXISTS (
       SELECT 1 FROM rich_doc WHERE id = question_richdoc.rich_doc_id AND deleted_at IS NULL));
END;
