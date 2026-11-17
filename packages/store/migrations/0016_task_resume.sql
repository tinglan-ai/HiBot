-- 0016_task_resume：被宿主重启打断的任务可以续跑（M3「可靠」）
-- 之前宿主启动时把 running 一律标 interrupted，一条跑了 40 分钟的构建就这么废了：
-- 输出没了、进程没了，用户只能重新说一遍"继续跑"。M3 的验收是"断点续跑"，
-- 所以任务行要能记两件事：它从哪条任务续出来的、这条链已经续过几次。
--
-- 为什么不覆盖原记录：续跑换了一条新命令、新的退出码、新的耗时，
-- 覆盖等于把"第一次跑了多久、怎么死的"抹掉——那正是用户复盘时要看的东西。
--
-- SQLite 的 ALTER TABLE ADD COLUMN 没有 IF NOT EXISTS（0013/0014 同此写法）；
-- 幂等由 migrate() 的 user_version 记账保证：每个文件只会执行一次，
-- 而 ADD COLUMN 在同一个文件里也只会出现一次。
ALTER TABLE task_runs ADD COLUMN resumed_from TEXT;

-- 链上已续跑次数（0 = 没续过）。到上限后宿主不再起新进程，
-- 只说"先看看到底卡在哪"——反复重跑一条注定失败的构建没有意义。
ALTER TABLE task_runs ADD COLUMN resume_count INTEGER NOT NULL DEFAULT 0;

-- 按 resumed_from 查链。部分索引：绝大多数任务是首跑，那一列全是 NULL
CREATE INDEX IF NOT EXISTS ix_task_runs_resumed_from ON task_runs (resumed_from) WHERE resumed_from IS NOT NULL;
