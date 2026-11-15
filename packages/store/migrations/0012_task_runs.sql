-- 0012_task_runs：任务中心的持久化台账（HIB-066/067）
-- 之前后台任务只活在 JobService 的内存 Map 里：应用一重启，列表就空了，
-- 用户昨天跑过的构建/测试连"跑过没有、成没成"都查不到。
-- 这里只记"任务是什么、什么时候跑、结果如何"；输出仍由 JobService 缓冲，
-- 重启后旧输出不在了，任务行本身要留着并明确标成 interrupted。

CREATE TABLE IF NOT EXISTS task_runs (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  -- 发起任务的 Bot。历史上可能没有（旧数据 / 单聊默认 Bot 被归档）
  agent_id      TEXT,
  -- 一个后台 job 只有一条任务记录。UNIQUE 让重复落账变成能看见的错误
  job_id        TEXT NOT NULL UNIQUE,
  -- 完整命令，列表只显示首行，详情里要能复制全文
  command       TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed', 'killed', 'interrupted')),
  created_at    INTEGER NOT NULL,
  -- 实际开跑时间；旧数据允许为空
  started_at    INTEGER,
  finished_at   INTEGER,
  exit_code     INTEGER,
  -- 输出字节数。按 UTF-8 计，和界面"多少输出"的展示口径一致
  output_bytes  INTEGER NOT NULL DEFAULT 0
);

-- 任务列表按「进行中/已完成」分组再按时间倒序：走这条索引不用全表扫
CREATE INDEX IF NOT EXISTS ix_task_runs_status_created ON task_runs (status, created_at);
