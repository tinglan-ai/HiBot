-- 0011_message_completion：消息完成标记
-- 之前"助手回复有没有跑完"只存在于内存的回合里：进程一重启、或 HTTP 请求失败，
-- 库里只剩一条 assistant 消息，分不清"说完了"和"说到一半断了"。内联重试必须能区分，
-- 否则要么把失败的半截回复当成成功（不许重试），要么允许重试一条已经完整的回复（重复回答）。
ALTER TABLE messages ADD COLUMN completed_at INTEGER;

-- 存量 assistant 消息无法还原当时的真实状态，按"已存在即视为完成"处理：
-- 升级前没有重试入口，老消息本来就不能重试；把它们判成未完成反而会让用户
-- 对一条早就答完的话点「重新生成」，再往上叠一份重复回答。
UPDATE messages SET completed_at = created_at WHERE role = 'assistant';
