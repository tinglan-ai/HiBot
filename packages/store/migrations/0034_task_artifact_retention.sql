ALTER TABLE task_artifacts ADD COLUMN expires_at INTEGER;
ALTER TABLE task_artifacts ADD COLUMN retained INTEGER NOT NULL DEFAULT 0 CHECK (retained IN (0, 1));
ALTER TABLE task_artifacts ADD COLUMN deleted_at INTEGER;

UPDATE task_artifacts SET expires_at = created_at + 30 * 86400000;
