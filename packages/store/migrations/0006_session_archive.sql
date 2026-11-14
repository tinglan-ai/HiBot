-- 0006_session_archive：会话软删（归档）
-- 不硬删：tool_audit.session_id 是 ON DELETE CASCADE，DELETE 一行会把"它当时想干什么"
-- 的证据、消息与片段一起抹掉，而且无法恢复。删除只是打一个时间戳。
ALTER TABLE sessions ADD COLUMN deleted_at INTEGER;

-- 列表与搜索只查活会话，部分索引比全表索引小得多，写会话时也不用维护已删行
CREATE INDEX IF NOT EXISTS ix_sessions_agent_alive
  ON sessions (agent_id, updated_at DESC) WHERE deleted_at IS NULL;
