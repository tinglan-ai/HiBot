-- 0022_delegation_attempt：委派上限按「这次尝试」计数
-- 单轮最多 2 次 Bot→Bot 委派，以前按 user_message_id 数：用户对同一条消息
-- 重试/重新生成时，旧 attempt 留下的委派计划仍占着上限，新 attempt 一次都委派不了。
-- attempt_id 由一次 runReplies 调用生成，计数只看当前 attempt。
-- 旧库升级后这一列为 NULL：旧计划照常恢复（恢复流程不数上限），只是不再拦新 attempt。
ALTER TABLE turn_plans ADD COLUMN attempt_id TEXT;

CREATE INDEX IF NOT EXISTS ix_turn_plans_attempt ON turn_plans (attempt_id, delegation_depth);
