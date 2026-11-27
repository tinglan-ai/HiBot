-- 0028_run_id：把「一轮」的标识记到产生它的那两行旁边（B0 后半段）
--
-- 为什么需要这两列：文件快照按 run_id 分组（0027），而用户点「撤销这一轮」时，
-- 界面手里只有一张工具卡 / 一条任务。它们必须能反查到 run_id，否则撤销不知道撤哪一个。
-- run_id 就是这一轮回合的 attempt（app.ts 的 runReplies 一处生成，重试换新值），
-- 不新造 id 体系。
--
-- turn_journal.run_id：断点续跑要用同一个 run_id 接着记。不存的话，重启后续跑出来的
--   工具调用会落到另一个 run 里——同一轮的文件改动被劈成两组，用户点一次「撤销这一轮」
--   只回滚一半，而界面上看不出还有另一半。
-- task_steps.run_id：任务详情要回答"这条任务改过哪些文件"，而快照只按 run 存。
--   步骤表已经是"哪一轮调了哪个工具"的台账，把 run_id 记在同一行是最短的连线。
--
-- 两列都可空：0028 之前的历史数据没有这个概念，读回 null，界面据此不给撤销入口
-- （点了会报错的按钮比没有按钮更糟）。
--
-- SQLite 的 ADD COLUMN 没有 IF NOT EXISTS；幂等由 migrate() 的 user_version 记账保证
-- （与 0013/0016/0026 同此写法）。

ALTER TABLE turn_journal ADD COLUMN run_id TEXT;
ALTER TABLE task_steps ADD COLUMN run_id TEXT;
