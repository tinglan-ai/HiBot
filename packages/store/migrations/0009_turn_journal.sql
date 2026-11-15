-- 0009_turn_journal：等审批时的回合断点（HIB-064）
-- 之前审批的"等待者"只是内存里的一个 Promise：进程一重启，那个回合就没了，
-- 待办卡变成一条永远点不动的红点，群聊里排在后面的人也永远轮不到。
-- 断点表把"续跑需要的一切"落到库里：用户的决定一到，就能从这里接着跑，
-- 而不是把整轮丢掉、让用户把需求重说一遍。

CREATE TABLE IF NOT EXISTS turn_journal (
  id                TEXT PRIMARY KEY,
  session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  -- 发起这次调用的 Bot。续跑要用它恢复人格、网关与档位
  agent_id          TEXT,
  -- 断点所在的 assistant 消息：续跑要把工具卡更新在原来那条消息里
  message_id        TEXT NOT NULL,
  -- 断点那次调用的工具卡片段。续跑复用它，否则同一次调用会显示两张卡
  tool_part_id      TEXT NOT NULL,
  -- 一条审批最多对应一个断点。UNIQUE 让"同一审批落了两个断点"变成能看见的错误
  approval_id       TEXT NOT NULL UNIQUE,
  tool_call_id      TEXT NOT NULL,
  tool_name         TEXT NOT NULL,
  -- 模型给的完整参数 JSON。续跑要重放校验与复核，不能只留预览
  arguments         TEXT NOT NULL,
  -- 这一轮里排在断点之后、还没执行的调用
  pending_calls     TEXT NOT NULL,
  -- 当时的完整模型上下文（含系统提示与已回灌的工具结果）
  chat_messages     TEXT NOT NULL,
  remaining_rounds  INTEGER NOT NULL,
  user_text         TEXT NOT NULL,
  -- request_tools 累积解锁的工具名
  requested_tools   TEXT NOT NULL,
  author_name       TEXT NOT NULL,
  -- 群聊参与者；单聊为 NULL（空数组表达不了"不是群聊"）
  participants      TEXT,
  created_at        INTEGER NOT NULL
);

-- 按会话查断点（会话详情、清理都走这条路）
CREATE INDEX IF NOT EXISTS ix_turn_journal_session ON turn_journal (session_id);
