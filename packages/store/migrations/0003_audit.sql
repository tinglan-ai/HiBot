-- 工具调用审计。追加式表：只 INSERT，不 UPDATE/DELETE（《10-架构/04》§7 红线 3）。
-- session_id 可空：会话之外的调用也要留痕；会话被删则审计随之清掉，避免孤儿行。
CREATE TABLE tool_audit (
  id            TEXT PRIMARY KEY,
  session_id    TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  message_id    TEXT,
  tool_name     TEXT NOT NULL,
  -- 脱敏预览，绝不放完整参数（红线 10）
  args_preview  TEXT NOT NULL,
  fingerprint   TEXT NOT NULL,
  verdict       TEXT NOT NULL CHECK (verdict IN ('allow','ask','deny')),
  outcome       TEXT NOT NULL CHECK (outcome IN ('ok','error','denied','skipped')),
  rule_id       TEXT NOT NULL,
  duration_ms   INTEGER,
  created_at    INTEGER NOT NULL
);
CREATE INDEX idx_tool_audit_session ON tool_audit(session_id, created_at DESC);
