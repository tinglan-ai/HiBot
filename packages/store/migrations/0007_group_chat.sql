-- 0007_group_chat：群聊地基（一个会话可以有多只 Bot）
-- 之前会话只挂一个 agent_id；群聊里"A 发起的会话、B 回的话"没法表达。
-- 参与者是会话与 Bot 的多对多；消息记作者；审批记发起 Bot（推送审批卡时要知道是谁要动工具）。

CREATE TABLE IF NOT EXISTS session_participants (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  -- 故意不加 REFERENCES agents(id)：sessions.agent_id 自己也没有这个约束，
  -- 两张表口径要一致。Bot 是软删的，归档后参与者行本来就该留着；
  -- "这个人还在不在"由宿主用 agents.get 判断，不在库层用外键决定。
  agent_id   TEXT NOT NULL,
  -- 进群时间：参与者列表按它排，先入群的在前
  joined_at  INTEGER NOT NULL,
  PRIMARY KEY (session_id, agent_id)
);

-- 反查"这个 Bot 参与了哪些会话"（会话列表、消息搜索都要走这条路）
CREATE INDEX IF NOT EXISTS ix_session_participants_agent
  ON session_participants (agent_id);

-- 回填老会话，否则升级后所有会话都没有参与者：
-- 原归属 Bot 就是唯一参与者，进群时间取会话创建时间（比升级时刻更接近事实）。
-- NOT EXISTS 让本语句在空库/重复执行时是无害的。
INSERT INTO session_participants (session_id, agent_id, joined_at)
  SELECT id, agent_id, created_at FROM sessions
  WHERE NOT EXISTS (SELECT 1 FROM session_participants p WHERE p.session_id = sessions.id);

-- 消息作者：assistant 消息知道是哪只 Bot 说的；user/system 为 NULL
ALTER TABLE messages ADD COLUMN author_agent_id TEXT;

-- 审批发起 Bot：群聊里光有 session_id 推不出是谁要调工具
ALTER TABLE approvals ADD COLUMN agent_id TEXT;
