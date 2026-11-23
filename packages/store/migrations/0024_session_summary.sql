-- 0025_session_summary：会话摘要（《10-架构/03》§5.1 三层记忆里的"短期记忆"）
--
-- 为什么开在 sessions 上、而不是像 0019 的群聊摘要那样单开一张表：
-- 一个会话只留**最新一份**摘要，三列永远整份一起读、整份一起写。会话列表是首屏最热
-- 的那条查询，单开表换来的就是每次列会话都要 JOIN 一次，而这里要的只是"这一行还带着
-- 它那句话"——与 0021 把 reply_policy 加在 sessions 上是同一个取向。
--
-- 为什么 summary 允许 NULL：NULL = 这个会话还没生成过摘要，不是"摘要为空"。
-- 界面据此决定要不要画那一行小字；宿主据此决定从第几轮接着往下追加。
--
-- 为什么还要 covered_seq：摘要是**一轮轮追加**出来的，不是每轮重写。"覆盖到第几条
-- 消息"决定下一轮从哪开始算新的、也决定界面能不能说"之后还有 N 条"。
-- 存 messages.seq 而不是时间戳：同一毫秒落库的两条消息时间戳相同，比时间会漏判。
-- DEFAULT 0 = 一条都没覆盖，正好是"还没生成过"的语义，与 summary IS NULL 一致；
-- NOT NULL 让读侧不必再为"这一列是 NULL 还是 0"分两种意思。
--
-- 为什么 summary_updated_at 可空：没生成过摘要就没有"什么时候写的"。它与 updated_at
-- 是两件事——updated_at 表示"这个会话刚被聊过"（列表排序用它），摘要写入刻意不碰它，
-- 否则每轮对话结束后列表排序会被自动总结顺手改掉。
--
-- 迁移只加列、不回填、不动旧行：ALTER TABLE ADD COLUMN 走默认值，老会话拿到
-- summary=NULL / covered_seq=0 / updated_at=NULL，读出来的行为与升级前完全一样
-- （都是"没有摘要"）。SQLite 的 ADD COLUMN 没有 IF NOT EXISTS，重复执行由迁移器的
-- user_version 记账挡住，做法与 0014（messages.completed_at）、0021（reply_policy）一致。
ALTER TABLE sessions ADD COLUMN summary TEXT;
ALTER TABLE sessions ADD COLUMN summary_covered_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN summary_updated_at INTEGER;
