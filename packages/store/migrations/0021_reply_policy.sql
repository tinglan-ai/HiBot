-- 0021_reply_policy：群聊「未点名时谁回」
-- 人多的群，每句话都唤醒所有人，钱和时间按人数乘；但"不点名就全员依次回"是
-- 升级前的行为，也是很多人想要的。所以做成每群一项设置，默认 all 保持旧行为。
-- 只存策略本身；哪天要支持"指定某只 Bot 主持"，再加列或换表，不加在值里。
ALTER TABLE sessions ADD COLUMN reply_policy TEXT NOT NULL DEFAULT 'all'
  CHECK (reply_policy IN ('all', 'primary'));
