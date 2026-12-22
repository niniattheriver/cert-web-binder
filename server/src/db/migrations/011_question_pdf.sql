-- 한 번에 같은 분야의 파일 둘은 받지 않는다. 문항별 마지막 반영 배치는 기존 change_log에 있다.
CREATE TABLE question_pdf (
  id INTEGER PRIMARY KEY,
  batch_id INTEGER NOT NULL REFERENCES import_batch(id),
  category_id INTEGER NOT NULL REFERENCES category(id),
  file_name TEXT NOT NULL,
  deleted_at TEXT,
  UNIQUE (batch_id, category_id)
);

-- 예전 배치도 실행 기록과 분야가 함께 맞는 파일이 하나뿐일 때만 연결한다.
-- 표지로 맞추기 전에는 파서 코드, 없으면 파일명에서 연도 접두어와 확장자를 뺀 값이 분야코드였다.
WITH applied AS (
  SELECT DISTINCT l.batch_id, q.category_id
    FROM change_log l JOIN question q ON q.id = l.entity_id
   WHERE l.actor_kind = 'import' AND l.entity = 'question' AND l.action = 'import'
), files AS MATERIALIZED (
  SELECT b.id AS batch_id, json_extract(f.value, '$.fileName') AS name,
         COALESCE(json_extract(f.value, '$.resolvedCategoryCode'),
                  NULLIF(trim(json_extract(f.value, '$.parse.categoryCode')), '')) AS code
    FROM import_batch b,
         json_each(CASE WHEN json_valid(b.summary_json) THEN b.summary_json END, '$.files') f
   WHERE b.kind = 'question_pdf' AND b.dry_run = 0 AND f.type = 'object'
)
INSERT INTO question_pdf (batch_id, category_id, file_name)
SELECT a.batch_id, a.category_id, f.name
  FROM applied a JOIN category c ON c.id = a.category_id JOIN files f ON f.batch_id = a.batch_id
 WHERE f.name <> '' AND c.code = COALESCE(f.code,
       CASE WHEN lower(substr(f.name, -4)) = '.pdf'
            THEN trim(CASE WHEN f.name GLOB '[0-9][0-9][0-9][0-9]_*'
                           THEN substr(f.name, 6, length(f.name) - 9)
                           ELSE substr(f.name, 1, length(f.name) - 4) END) END)
 GROUP BY a.batch_id, a.category_id HAVING COUNT(*) = 1;

-- 삭제한 문항의 연결도 함께 숨긴다. 같은 문항을 다시 반영하면 그때 숨긴 연결만 복원한다.
ALTER TABLE question_passage ADD COLUMN deleted_at TEXT;
ALTER TABLE question_richdoc ADD COLUMN deleted_at TEXT;
UPDATE question_passage SET deleted_at = q.deleted_at FROM question q
 WHERE question_passage.question_id = q.id AND q.deleted_at IS NOT NULL;
UPDATE question_richdoc SET deleted_at = q.deleted_at FROM question q
 WHERE question_richdoc.question_id = q.id AND q.deleted_at IS NOT NULL;
CREATE TRIGGER trg_question_evidence_deleted AFTER UPDATE OF deleted_at ON question
WHEN NEW.deleted_at IS NOT OLD.deleted_at BEGIN
  UPDATE question_passage SET deleted_at = NEW.deleted_at WHERE question_id = NEW.id AND deleted_at IS OLD.deleted_at;
  UPDATE question_richdoc SET deleted_at = NEW.deleted_at WHERE question_id = NEW.id AND deleted_at IS OLD.deleted_at;
END;

-- 지운 문항에서만 쓰는 발췌는 화면에 내지 않는다. 새 판본 이관은 원래 표를 써서 복원 뒤에도 위치를 추적한다.
CREATE VIEW visible_passage AS
SELECT p.* FROM passage p
 WHERE p.deleted_at IS NULL
   AND (NOT EXISTS (SELECT 1 FROM question_passage qp WHERE qp.passage_id = p.id)
        OR EXISTS (SELECT 1 FROM question_passage qp WHERE qp.passage_id = p.id AND qp.deleted_at IS NULL));
