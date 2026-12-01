-- 0032_compaction_part: allow durable context-compaction summaries as message parts.
-- Rebuild the table to update its CHECK constraint while preserving existing rows and search triggers.
DROP TRIGGER IF EXISTS trg_message_search_ai;
DROP TRIGGER IF EXISTS trg_message_search_au;
DROP TRIGGER IF EXISTS trg_message_search_ad;
-- Rebuilding message_parts changes SQLite rowids; discard the virtual index so its stale
-- rowids cannot point at a different part after the rebuild. It will be warmed from the queue.
DROP TABLE IF EXISTS message_search;

CREATE TABLE message_parts_new (
  id          TEXT PRIMARY KEY,
  message_id  TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('text','reasoning','tool_call','attachment','compaction')),
  ordinal     INTEGER NOT NULL,
  content     TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  UNIQUE (message_id, ordinal)
);

INSERT INTO message_parts_new (id, message_id, kind, ordinal, content, created_at)
SELECT id, message_id, kind, ordinal, content, created_at FROM message_parts;
DROP TABLE message_parts;
ALTER TABLE message_parts_new RENAME TO message_parts;

CREATE TRIGGER IF NOT EXISTS trg_message_search_ai
AFTER INSERT ON message_parts
WHEN new.kind = 'text'
BEGIN
  INSERT INTO message_search_queue (part_rowid) VALUES (new.rowid)
  ON CONFLICT (part_rowid) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS trg_message_search_au
AFTER UPDATE OF content ON message_parts
WHEN new.kind = 'text' OR old.kind = 'text'
BEGIN
  INSERT INTO message_search_queue (part_rowid) VALUES (new.rowid)
  ON CONFLICT (part_rowid) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS trg_message_search_ad
AFTER DELETE ON message_parts
WHEN old.kind = 'text'
BEGIN
  INSERT INTO message_search_queue (part_rowid) VALUES (old.rowid)
  ON CONFLICT (part_rowid) DO NOTHING;
END;

DELETE FROM message_search_queue;
INSERT OR IGNORE INTO message_search_queue (part_rowid)
SELECT rowid FROM message_parts WHERE kind = 'text' AND content <> '';
