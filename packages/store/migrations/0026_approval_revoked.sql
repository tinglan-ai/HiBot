-- 0026_approval_revoked：审批的第四个终态「复核未通过」与后台回合标记（批次 A2 / A4）
--
-- A2：用户批准之后、工具真正执行之前，宿主会按《10-架构/04》§7 红线 8 重跑一次
-- decideApproval。复核没过时那次操作一次都没执行，可库里那条审批停在「已批准」——
-- 翻历史的人会以为删除真的发生了。少记一笔不是问题，记错一笔才是。
-- 所以补一个终态 revoked，并用两列把「为什么改判」留下来（历史里要显示原因，
-- 只进日志等于用户看不到）。
--
-- revoked 是终态：decide() 的 CAS 只从 pending/suspended 出发，复核改判只从
-- approved_once/approved_always 出发；已经 revoked 的再决定一律 409。
--
-- A4：审批的等待上限取决于「这一轮是谁发起的」（交互 1 小时、后台任务与定时规则
-- 12 小时）。这个判断只在发起那一刻成立，所以随审批一起落库：重启之后，界面还要
-- 靠它决定要不要提醒「今晚不处理它会失效」。
--
-- SQLite 的 ALTER TABLE ADD COLUMN 没有 IF NOT EXISTS（0013/0016 同此写法）；
-- 幂等由 migrate() 的 user_version 记账保证。

ALTER TABLE approvals ADD COLUMN revoked_at INTEGER;
ALTER TABLE approvals ADD COLUMN revoked_reason TEXT;

-- 0 = 交互回合（默认值；0026 之前的历史数据也按它读）；1 = 后台任务 / 定时规则 / 重启后补跑的回合
ALTER TABLE approvals ADD COLUMN background INTEGER NOT NULL DEFAULT 0;
