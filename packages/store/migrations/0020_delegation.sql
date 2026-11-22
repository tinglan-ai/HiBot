-- 0020_delegation：Bot 之间的委派（多智能体协作）
-- 群聊里一只 Bot 可以在回复第一行开头写「@某位同事」，把活交给对方接着跑。
-- 消息要能标出「由谁委派」：界面上这条回复属于一次交接，不是用户直接问出来的。
-- 回合计划要能描述一条委派回合（谁委派的、为什么、上下文截到哪条消息），
-- 否则进程重启后那条委派回复就补不回来，或者补出来的消息看不出是被委派的。
--
-- 委派深度用 0/1/2 区分：0 = 用户这一轮直接唤醒的；>0 = 同事委派出来的回合。
-- 单轮 2 条的上限靠 turn_plans 里 delegation_depth > 0 的行数算，
-- 不靠内存计数：进程重启后计数必须仍然准确。

ALTER TABLE messages ADD COLUMN delegated_by_agent_id TEXT;
ALTER TABLE messages ADD COLUMN delegation_reason TEXT;

ALTER TABLE turn_plans ADD COLUMN delegation_depth INTEGER NOT NULL DEFAULT 0;
ALTER TABLE turn_plans ADD COLUMN delegated_by_agent_id TEXT;
ALTER TABLE turn_plans ADD COLUMN delegation_reason TEXT;
-- 委派者那条回复的 seq：恢复时把上下文截到这里，被委派者才看得到交办它的那句话
ALTER TABLE turn_plans ADD COLUMN delegation_source_seq INTEGER;
