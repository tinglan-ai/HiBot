-- 0019_group_summary：群聊摘要（M3）
-- 一个群聊了几十轮之后，新来的人（或隔几天回来的自己）看不出"这个群到底聊了什么、
-- 定下了什么"。摘要是模型生成的一段话 + 几条要点，落库才能跨重启复用：
-- 不落库的话每开一次面板都得再花一次模型调用，而用户想看的常常就是"上次总结的那份"。
--
-- 一个会话只留**最新一份**（UNIQUE(session_id) + upsert）：历史摘要没有产品价值，
-- 拿两版做 diff 属于过度设计。

CREATE TABLE IF NOT EXISTS group_summaries (
  id          TEXT PRIMARY KEY,
  -- 会话被硬删时摘要随之清掉，与 0003 审计表、0015 用量表同一个取向（不留孤儿行）。
  -- UNIQUE 让"重复生成"落在同一行上：一个会话永远只有一份摘要。
  session_id  TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
  -- epoch ms。界面用"覆盖到 3 分钟前"说它有多新
  created_at  INTEGER NOT NULL,
  -- 生成这一份用的是哪个模型（换过网关之后能看出是谁总结的）
  model       TEXT NOT NULL,
  -- 这份摘要覆盖到会话里的哪条消息（messages.seq）：与它之后的消息条数一起
  -- 决定界面要不要提示"之后还有 N 条新的"。存 seq 而不是时间戳——同一毫秒
  -- 落库的两条消息时间戳相同，比较会漏判。
  covered_seq INTEGER NOT NULL,
  -- 要点数组的 JSON 文本（"['周五交周报']"）。要点是几条短句，为它单开一张表
  -- 换来的是每次读都要 JOIN；这里宁可直接存。
  points      TEXT NOT NULL,
  -- 一句话总述。模型没按 JSON 回时，整段回话原样落在这一列（降级路径）
  text        TEXT NOT NULL
);
