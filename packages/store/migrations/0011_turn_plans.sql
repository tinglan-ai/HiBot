-- 0011_turn_plans：群聊回合计划（并行回复 + 重启后续跑）
-- 群聊一条用户消息会唤醒多只 Bot，每个参与者各跑一整轮。进程在中间被杀时，
-- 内存里的"还有谁没回"就没了：journal 只保存挂起审批的那一只，后面的同事永远轮不到。
-- 这张表把"这一轮谁该回、已经回了谁"落库，启动时据此补齐，且已回过的人绝不重跑。

CREATE TABLE IF NOT EXISTS turn_plans (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  -- 触发这一轮的用户消息。恢复时要读回原文，不能靠客户端再发一遍
  user_message_id TEXT NOT NULL,
  -- 这一轮应该回复的参与者 id（JSON 数组，顺序与用户发消息时一致）
  responder_ids   TEXT NOT NULL,
  -- 已经跑完的参与者 id（JSON 数组，按完成顺序追加）
  completed_ids   TEXT NOT NULL DEFAULT '[]',
  status          TEXT NOT NULL DEFAULT 'running'
                  CHECK (status IN ('running', 'done', 'failed')),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

-- 启动恢复只关心还没结束的 plan；done/failed 是历史，不进入扫描
CREATE INDEX IF NOT EXISTS ix_turn_plans_running ON turn_plans (status) WHERE status = 'running';
