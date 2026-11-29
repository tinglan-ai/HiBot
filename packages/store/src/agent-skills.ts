import { allRows, getRow, type Db } from "./db.js";

export interface AgentSkillRow {
  agentId: string;
  skillId: string;
  enabledAt: string;
}

interface RawAgentSkill {
  agent_id: string;
  skill_id: string;
  enabled_at: string;
}

const toRow = (row: RawAgentSkill): AgentSkillRow => ({
  agentId: row.agent_id,
  skillId: row.skill_id,
  enabledAt: row.enabled_at,
});

export function createAgentSkillsRepo(db: Db) {
  return {
    list(agentId?: string): AgentSkillRow[] {
      const rows = agentId === undefined
        ? allRows<RawAgentSkill>(db, "SELECT * FROM agent_skills ORDER BY enabled_at ASC, rowid ASC")
        : allRows<RawAgentSkill>(db, "SELECT * FROM agent_skills WHERE agent_id = ? ORDER BY enabled_at ASC, rowid ASC", agentId);
      return rows.map(toRow);
    },
    listEnabled(agentId: string): string[] {
      return allRows<{ skill_id: string }>(db, "SELECT skill_id FROM agent_skills WHERE agent_id = ? ORDER BY enabled_at ASC, rowid ASC", agentId).map((row) => row.skill_id);
    },
    isEnabled(agentId: string, skillId: string): boolean {
      return getRow<RawAgentSkill>(db, "SELECT * FROM agent_skills WHERE agent_id = ? AND skill_id = ?", agentId, skillId) != null;
    },
    setEnabled(agentId: string, skillId: string, enabled: boolean): void {
      if (enabled) {
        db.prepare("INSERT INTO agent_skills (agent_id, skill_id, enabled_at) VALUES (?, ?, ?) ON CONFLICT(agent_id, skill_id) DO NOTHING")
          .run(agentId, skillId, new Date().toISOString());
      } else {
        db.prepare("DELETE FROM agent_skills WHERE agent_id = ? AND skill_id = ?").run(agentId, skillId);
      }
    },
    removeSkill(skillId: string): number {
      return Number(db.prepare("DELETE FROM agent_skills WHERE skill_id = ?").run(skillId).changes);
    },
  };
}

export type AgentSkillsRepo = ReturnType<typeof createAgentSkillsRepo>;
