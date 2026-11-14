-- 审批记录。存 SQLite 而不是内存：应用重启后审批卡还在（《10-架构/04》§4.5 要点 2）。
CREATE TABLE approvals (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  tool_name     TEXT NOT NULL,
  description   TEXT NOT NULL,
  reason        TEXT NOT NULL,
  args_preview  TEXT NOT NULL,
  args_raw      TEXT NOT NULL,
  fingerprint   TEXT NOT NULL,
  -- 记住的粒度；NULL 表示这一类不允许记住（密钥读取、递归删除、系统目录）
  grant_scope   TEXT,
  status        TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  decided_at    INTEGER
);
CREATE INDEX idx_approvals_pending ON approvals(session_id, status, created_at DESC);
CREATE INDEX idx_approvals_expiry ON approvals(status, expires_at);

-- 已记住的授权。指纹是唯一的，命中即放行。
CREATE TABLE grants (
  fingerprint  TEXT PRIMARY KEY,
  tool_name    TEXT NOT NULL,
  grant_scope  TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);
CREATE INDEX idx_grants_expiry ON grants(expires_at);
