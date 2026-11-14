-- 0005_persona_versions：人格版本历史
-- 改坏人格要能退回去。每次保存留一份快照，回滚时按 id 取回原文。
-- agent_id 级联删除：Bot 彻底删掉后不留孤儿行（回收站里的软删不算，历史还在）。

CREATE TABLE persona_versions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id   TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  persona    TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- 查询永远是"某 Bot 最近 N 版、新的在前"。id 兜底：同一毫秒保存的两版
-- created_at 完全相等，只按时间排出来的顺序不确定；自增 id 才是真正的写入序。
CREATE INDEX ix_persona_versions_agent ON persona_versions (agent_id, created_at DESC, id DESC);
