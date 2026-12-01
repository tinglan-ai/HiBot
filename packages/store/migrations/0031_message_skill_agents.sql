-- 0031_message_skill_agents: preserve which group participants were authorized for an explicit skill invocation.
-- A group message stores one shared body snapshot, but only agents enabled for that skill at send time may expand it in history.
ALTER TABLE messages ADD COLUMN skill_agent_ids TEXT NOT NULL DEFAULT '[]';
