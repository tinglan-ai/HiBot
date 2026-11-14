-- 0001_init：会话、消息、消息片段
-- 约定：id 用 ULID 的 TEXT 形式；时间戳用 INTEGER(epoch ms)

CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT PRIMARY KEY,
  agent_id    TEXT NOT NULL,
  title       TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_sessions_agent_updated
  ON sessions (agent_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id                TEXT PRIMARY KEY,
  session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role              TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
  -- 会话内单调递增，用于稳定排序与断线续传
  seq               INTEGER NOT NULL,
  client_message_id TEXT,
  created_at        INTEGER NOT NULL,
  UNIQUE (session_id, seq)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_messages_client_id
  ON messages (session_id, client_message_id)
  WHERE client_message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS message_parts (
  id          TEXT PRIMARY KEY,
  message_id  TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('text','reasoning','tool_call','attachment')),
  ordinal     INTEGER NOT NULL,
  content     TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  UNIQUE (message_id, ordinal)
);
