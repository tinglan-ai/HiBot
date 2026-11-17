-- 0015_usage：按回合的 token 用量台账（M3「可靠」第一块）
-- 之前 usage 只在 message.completed 事件里飘一下：刷新就没了，"这周花了多少、
-- 哪个 Bot 最贵、这个任务用了多少"根本没有数据源。网关在流末尾回的 usage 是唯一
-- 真实来源，落到库里才能跨重启回答这三个问题。
-- 只记量、不记钱：单价会变，折算成金额是读出时的事（见 packages/host/src/usage.ts）。

CREATE TABLE IF NOT EXISTS usage_events (
  id                TEXT PRIMARY KEY,
  -- epoch ms；时间口径（今天/近 7 天）全靠它
  created_at        INTEGER NOT NULL,
  -- 会话被硬删时用量随之清掉，与 0003 审计表的取向一致（不留孤儿行）。
  -- 平时删除会话只是打时间戳，所以历史用量仍然在。
  session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  -- 这一轮是谁在说话。历史数据 / 单聊没记作者时为 NULL
  agent_id          TEXT,
  -- 回这一次 usage 的网关。测试与 E2E 的注入替身也有 id，不靠猜用户配置
  provider_id       TEXT,
  model             TEXT NOT NULL,
  prompt_tokens     INTEGER NOT NULL,
  completion_tokens INTEGER NOT NULL,
  -- 冗余总量：按"这周多少 token"汇总时省一次加法，也方便和网关后台对账
  total_tokens      INTEGER NOT NULL,
  -- 这条用量属于哪个后台任务。只有"这一轮刚好起了一个任务"时才填得动：
  -- 一轮起了两个任务就分不清谁花了多少，宁可留空也不去分摊（分摊出来的数是编的）
  task_id           TEXT
);

-- 时间口径（今天/近 7 天/全部）直接扫这一段
CREATE INDEX IF NOT EXISTS ix_usage_events_created ON usage_events (created_at);
-- "哪个 Bot 最贵"：按 Bot 分组再按时间窗过滤，走这一条
CREATE INDEX IF NOT EXISTS ix_usage_events_agent_created ON usage_events (agent_id, created_at);
-- 任务详情查"本任务花了多少"。部分索引：绝大多数行的 task_id 是空的
CREATE INDEX IF NOT EXISTS ix_usage_events_task ON usage_events (task_id) WHERE task_id IS NOT NULL;
