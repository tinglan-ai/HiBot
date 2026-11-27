-- 0025_rules：定时规则（PRD E7「到点自己干活」）
-- 一条规则 = 「每天 9:00，给这个 Bot 发这句话」。到点宿主新建一个会话、发那句话、
-- 跑一整轮，结果进「需要你」或通知。这是"AI 同事"主动性的唯一来源：
-- 没有它，助手永远只在你敲字之后才存在。
--
-- 为什么 last_* 三列是"最近一次"而不是历史表：用户要回答的是"这条规则昨天跑成没有、
-- 结果在哪个会话里"，不是审计流水（审计有 tool_audit，规则运行是一次普通回合）。
-- 留一行就够，多开一张 run 表只会让列表查询多一次 JOIN。
--
-- 为什么 fail_count 要落库而不是只在内存里数：自动暂停必须跨重启成立。
-- 只在内存里数的话，用户每次重开应用都白送三次失败机会，一个每次都挂的规则
-- 会永远在后台每隔一小时烧一轮模型钱。
--
-- 为什么 paused_reason 与 enabled 分开：enabled=0 既可能是"用户自己关的"
-- （没有原因可说），也可能是"我们替用户关的"（必须说清为什么，否则用户只会看到
-- 一个自己没动过的开关躺在关的位置上）。两种状态的界面文案完全不同。
--
-- 时间列用 TEXT 存 ISO 字符串而不是 epoch ms：cron 是"按本地墙上时间"算的东西，
-- 用户读到"2026-11-27T09:00:00"时不必在心里做一次时区换算；而 SQLite 的 TEXT
-- 字典序对 ISO 串恰好等于时间序，按 last_run_at 排序照样走索引。

CREATE TABLE IF NOT EXISTS rules (
  id              TEXT PRIMARY KEY,
  -- 规则跑在哪个 Bot 名下。Bot 被硬删时规则一起消失（平时 Bot 只是软删归档，
  -- 那种情况下规则留着，但调度时会因为 Bot 不在而失败一次——失败三次自动暂停）
  agent_id        TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  -- 用户起的名字（「早报」）。它同时是定时回合的会话标题：列表里一眼认出这是哪条规则跑出来的
  name            TEXT NOT NULL,
  -- 到点发给 Bot 的那句话
  prompt          TEXT NOT NULL,
  -- 5 段标准 cron：分 时 日 月 周（按本机时区解释）
  cron            TEXT NOT NULL,
  enabled         INTEGER NOT NULL DEFAULT 1,
  -- 最近一次开始运行的时间（ISO）。失败/跳过也写：它是"下次从哪天算起"的锚点
  last_run_at     TEXT,
  -- 'ok' | 'failed' | 'skipped'。NULL = 还没跑过
  last_status     TEXT,
  -- 最近一次跑出来的会话，用户从规则列表点进去就看得到结果
  last_session_id TEXT,
  -- 连续失败次数，成功一次清零；到 3 次自动暂停
  fail_count      INTEGER NOT NULL DEFAULT 0,
  -- 自动暂停时写原因（「连续 3 次失败」）。NULL = 没被自动暂停过
  paused_reason   TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

-- 规则列表按 Bot 取（Bot 设置页要显示"这个同事有几条定时任务"）
CREATE INDEX IF NOT EXISTS ix_rules_agent ON rules (agent_id);
-- 调度器每次排期都只取 enabled = 1 的那几条：绝大多数规则是启用的，
-- 这个索引的价值在"停用了一堆之后"仍然只扫一小段
CREATE INDEX IF NOT EXISTS ix_rules_enabled ON rules (enabled);
