-- 0027_file_snapshots：一轮改了什么（B0 文件历史与「撤销这一轮」）
--
-- 一行 = 「这一轮第一次碰到某个文件时，它是什么样」。撤销就是按 run 把这些行回放一遍。
--
-- 为什么同一轮同一文件只能有一行：留多行的话，撤销会先回到第二步、再回到第一步，
-- 最后停在哪一步取决于遍历顺序。UNIQUE + INSERT OR IGNORE 兜住这个不变量，
-- 引擎那边也会先 get 一次再决定要不要复制——两道闸，是因为"备份的是改后内容"
-- 这种错只会在撤销时才发现，而那时用户已经在丢数据的边缘了。
--
-- 为什么备份内容放磁盘、表里只存路径：一个文件几 MB，500MB 的上限放进库里等于把
-- 数据库撑成一个二进制仓库，用户也没法自己进 .backup 目录翻。备份目录是
-- <工作区>/.backup/<run_id>/<相对路径>，和原来按时间戳平铺的备份在同一个 .backup 下。
--
-- kind 四态（这四种不是设计出来的，是 TabTin 的 file-history-core 踩过坑写下来的）：
--   file           普通文件，backup_path 有值；撤销 = 逐字节复制回去
--   absent         这一轮第一次碰到时它还不存在（本轮新建）；撤销 = 删掉它
--   unsupported    软链 / 目录 / 设备文件：**不备份，撤销也绝不碰它**。
--                  只分"有备份/没备份"的话，软链和目录会被当成 absent 去删——
--                  删目录是不可逆的破坏，而删软链删的是链本身，用户会以为删的是文件
--   backup-failed  想备份但失败了（磁盘满、权限不足）。**必须落库**：不落库就等于
--                  这个文件在撤销时被静默跳过，用户以为全恢复了其实没有（INV-1 / INV-5）
--
-- 索引只有 created_at 一个：按 run 取（listByRun）靠 UNIQUE(run_id, abs_path) 的前缀，
-- 而清理是按"最旧的 run"挑的，所以要一个按时间的索引。run_id 单列索引是多余的。
--
-- created_at 是 epoch ms：清理与排序只比大小，数字列比 ISO 串省空间；要给界面看时再换算。

CREATE TABLE IF NOT EXISTS file_snapshots (
  run_id      TEXT NOT NULL,
  -- 文件的绝对路径（写入前已 resolve 且校验在工作区内，见 host/src/file-history.ts）
  abs_path    TEXT NOT NULL,
  -- 备份文件的绝对路径；只有 kind = 'file' 有值
  backup_path TEXT,
  -- 'file' | 'absent' | 'unsupported' | 'backup-failed'，见上面的注释
  kind        TEXT NOT NULL,
  -- 备份失败 / 不支持的原因（「磁盘满」「目录」）。撤销时要把这句话原样告诉用户，
  -- 只说"没恢复"等于让用户自己猜为什么
  reason      TEXT,
  created_at  INTEGER NOT NULL,
  UNIQUE (run_id, abs_path)
);

CREATE INDEX IF NOT EXISTS ix_file_snapshots_created ON file_snapshots (created_at);
