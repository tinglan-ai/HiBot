-- 0029_agent_skills: per-Bot skill grants and explicit invocation snapshots.
-- Skill files remain the source of truth; message snapshots keep historical context stable.

CREATE TABLE IF NOT EXISTS agent_skills (
  agent_id   TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  skill_id   TEXT NOT NULL,
  enabled_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, skill_id)
);

CREATE INDEX IF NOT EXISTS ix_agent_skills_skill ON agent_skills (skill_id);

ALTER TABLE messages ADD COLUMN skill_id TEXT;
ALTER TABLE messages ADD COLUMN skill_body TEXT;
