-- 0013_approval_resume_error：审批续跑失败原因（HIB-061）
-- 之前这个原因只存在宿主进程内存里（stuckResumes），重启一次就没了。
-- 而"已批准但没执行"最常见的原因正是重启后网关没了 / Bot 被归档——
-- 用户下次打开应用时最该看到它，所以必须落库，并随待办/历史 DTO 返回。

ALTER TABLE approvals ADD COLUMN resume_error TEXT;
