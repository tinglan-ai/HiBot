-- 0017_task_steps：任务的多步骤与产物（HIB-068 后半截）
-- 之前一条后台任务只有"命令 + 输出 + 退出码"：一轮里"先写文件、再构建、再跑测试"
-- 在任务中心是四条互不相干的记录，用户看不出它们属于同一件事，也说不出这条任务
-- 到底产出了哪些文件。这里按"一次工具调用 = 一步"记账，产物只认写文件的工具。
--
-- 归属只给"起了后台任务的那一轮"：普通对话的工具卡片已经把"调了什么、成没成"show 得
-- 很清楚，再存一份是重复存储，而且没有任务可以挂。

CREATE TABLE IF NOT EXISTS task_steps (
  id          TEXT PRIMARY KEY,
  -- 任务被删（会话级联，或数据清理）时步骤一起消失：没有归属的步骤是垃圾
  task_id     TEXT NOT NULL REFERENCES task_runs (id) ON DELETE CASCADE,
  -- 同一任务内从 1 递增。界面按它排序，也是"这一轮到底走了几步"的口径
  seq         INTEGER NOT NULL,
  -- 这一轮落账的那条 assistant 消息。不带外键：消息删了，任务步骤仍然说明当时发生了什么
  message_id  TEXT,
  tool_name   TEXT NOT NULL,
  -- 一句人话（「写文件 · notes/todo.md」），界面直接显示，不在渲染器里再拼一遍
  label       TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('ok', 'error', 'denied')),
  started_at  INTEGER NOT NULL,
  finished_at INTEGER NOT NULL,
  -- 工具卡上那句结果摘要（「退出码 1」/「用户拒绝了」），鼠标悬停时才看
  note        TEXT,
  -- 重复落账要撞出来：同一步写两次是程序错误，不是"多跑了一步"
  UNIQUE (task_id, seq)
);

-- 按任务取步骤。
-- 不再单独建 (task_id, seq) 索引：上面的 UNIQUE 已经建了同形状的唯一索引，
-- 查询 WHERE task_id = ? ORDER BY seq 直接走它，再加一条是白占写入开销。

CREATE TABLE IF NOT EXISTS task_artifacts (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES task_runs (id) ON DELETE CASCADE,
  -- 绝对路径：界面要能直接复制到终端里打开（不在这里做"相对路径美颜"）
  path       TEXT NOT NULL,
  -- 写入那一刻的文件大小。之后文件可能又被别人改过，这个数只说明"这一步产出了多大"
  bytes      INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  message_id TEXT,
  -- 同一个文件被写两次只记一条（更新 bytes）：产物是"这条任务产出了哪些文件"，
  -- 不是"写过几次"
  UNIQUE (task_id, path)
);

CREATE INDEX IF NOT EXISTS ix_task_artifacts_task ON task_artifacts (task_id);
