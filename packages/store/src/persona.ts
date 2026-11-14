import { allRows, getRow, type Db, runStatement } from "./db.js";

/**
 * 每个 Bot 保留多少版人格。
 *
 * 定 20 而不是无限：版本表是给"改坏了退回去"用的，翻到第 21 版之前用户早就
 * 手动改回来了；再往下留只是白占磁盘，还会让列表接口没有上限。
 */
const MAX_VERSIONS_PER_AGENT = 20;

export interface PersonaVersionRow {
  id: number;
  agentId: string;
  persona: string;
  /** 该版被保存的时刻（毫秒） */
  createdAt: number;
}

interface RawPersonaVersion {
  id: number;
  agent_id: string;
  persona: string;
  created_at: number;
}

const toRow = (r: RawPersonaVersion): PersonaVersionRow => ({
  id: r.id,
  agentId: r.agent_id,
  persona: r.persona,
  createdAt: r.created_at,
});

export function createPersonaRepo(db: Db) {
  return {
    /**
     * 追加一版，然后把该 Bot 的历史修剪到最近 MAX_VERSIONS_PER_AGENT 版。
     *
     * 修剪与列表都按自增 id 排序：id 就是写入序，同一毫秒保存的多版也分得清；
     * 用 created_at 当主序时，系统时间被往回拨会把刚插入的那版当成最旧的删掉。
     */
    append(agentId: string, persona: string, now = Date.now()): PersonaVersionRow {
      const result = db
        .prepare("INSERT INTO persona_versions (agent_id, persona, created_at) VALUES (?, ?, ?)")
        .run(agentId, persona, now);
      const id = Number(result.lastInsertRowid);

      // 不显式开事务：node:sqlite 这条连接是同步的，两条语句之间插不进别人的写；
      // 万一这条 DELETE 失败，最坏是多留一版，下次 append 会顺手清掉。
      runStatement(
        db,
        `DELETE FROM persona_versions
          WHERE agent_id = ?
            AND id NOT IN (
              SELECT id FROM persona_versions
               WHERE agent_id = ?
               ORDER BY id DESC
               LIMIT ?
            )`,
        agentId,
        agentId,
        MAX_VERSIONS_PER_AGENT,
      );

      return { id, agentId, persona, createdAt: now };
    },

    /** 新的在前。limit 默认就是全部保留量：界面第一屏永远够，不需要再翻页。 */
    list(agentId: string, limit = MAX_VERSIONS_PER_AGENT): PersonaVersionRow[] {
      return allRows<RawPersonaVersion>(
        db,
        "SELECT * FROM persona_versions WHERE agent_id = ? ORDER BY id DESC LIMIT ?",
        agentId,
        limit,
      ).map(toRow);
    },

    /**
     * 取某一版。agentId 是必填的查询条件，不是可选的过滤：
     * 回滚接口只拿到 versionId，若不校验归属，拿 A 的 id 就能把 B 的人格改掉。
     */
    get(agentId: string, versionId: number): PersonaVersionRow | null {
      const raw = getRow<RawPersonaVersion>(
        db,
        "SELECT * FROM persona_versions WHERE id = ? AND agent_id = ?",
        versionId,
        agentId,
      );
      return raw ? toRow(raw) : null;
    },
  };
}
