import type {
  ExportBot,
  ExportMessage,
  ExportSession,
  ExportTaskArtifact,
  ExportTaskRun,
  ExportTaskStep,
} from "@hibot/protocol";
import { DAY_MS, DEFAULT_ARTIFACT_RETENTION_DAYS } from "./artifact-prune.js";
import { allRows, type Db } from "./db.js";
import { newId } from "./ids.js";

/**
 * 导出 / 导入的落库侧（M3「可靠」：数据是我的，能拿走）。
 *
 * 为什么单独一个模块，而不是给每个 repo 加一个 import 方法：
 * **导入必须是一个事务**——半套数据（有 Bot 没会话、有会话没消息）比一条都没导进来更糟，
 * 用户看到的是一堆空对话，还以为原来的东西被换掉了。而各 repo 的 insert 方法自己
 * 开 BEGIN/COMMIT（见 messages.append 的注释：调用方不能在事务里调它），
 * 拼起来就没法整体回滚。所以这里直接用一条连接、一段事务，把需要的列写清楚。
 *
 * 只 INSERT，永远不 UPDATE/DELETE：导入是"合并"，不是"恢复出厂"。
 */

/**
 * 导出用的原始快照。
 *
 * 列名在 SQL 里直接起成驼峰：这些行马上要变成导出包的 JSON，
 * 再过一层 mapper 只是多一处可以写错列名的地方。
 */
export interface TransferSnapshot {
  /** 含已归档的 Bot：归档不等于没发生过，用户搬走数据时它们也该在 */
  agents: Array<{
    id: string;
    name: string;
    emoji: string;
    avatar: string | null;
    persona: string;
    model: string | null;
    providerId: string | null;
    tier: "readonly" | "workspace" | "full";
    createdAt: number;
    updatedAt: number;
    archivedAt: number | null;
  }>;
  /** 含已删除的会话：用户说"我的数据能拿走"，删掉的那些也算他的 */
  sessions: Array<{
    id: string;
    agentId: string;
    title: string | null;
    /** 群聊「未点名时谁回」：跟着会话走，导入后不能退回默认 all */
    replyPolicy: "all" | "primary";
    createdAt: number;
    updatedAt: number;
    archivedAt: number | null;
  }>;
  participants: Array<{ sessionId: string; agentId: string; joinedAt: number }>;
  messages: Array<{
    id: string;
    sessionId: string;
    role: "user" | "assistant" | "system";
    seq: number;
    authorAgentId: string | null;
    /** 委派者：导出时按 id 查名字，包内用 byBotName 表达 */
    delegatedByAgentId: string | null;
    delegationReason: string | null;
    createdAt: number;
    completedAt: number | null;
    parts: Array<{
      kind: "text" | "reasoning" | "tool_call" | "attachment" | "compaction";
      ordinal: number;
      content: string;
      createdAt: number;
    }>;
  }>;
  approvals: Array<{
    sessionId: string;
    agentId: string | null;
    toolName: string;
    description: string;
    reason: string;
    argsPreview: string;
    status: string;
    createdAt: number;
    decidedAt: number | null;
  }>;
  taskRuns: Array<{
    /** 只用来把步骤与产物挂回它们那条任务：任务 id 换台机器就失效，包里不带它 */
    id: string;
    sessionId: string;
    agentId: string | null;
    command: string;
    status: "running" | "done" | "failed" | "killed" | "interrupted";
    createdAt: number;
    startedAt: number | null;
    finishedAt: number | null;
    exitCode: number | null;
    outputBytes: number;
    /** 步骤按 seq、产物按写入顺序。和 messages.parts 一样内联在任务里 */
    steps: ExportTaskStep[];
    artifacts: ExportTaskArtifact[];
  }>;
  audit: Array<{
    sessionId: string | null;
    messageId: string | null;
    toolName: string;
    argsPreview: string;
    fingerprint: string;
    verdict: "allow" | "ask" | "deny";
    outcome: "ok" | "error" | "denied" | "skipped";
    ruleId: string;
    durationMs: number | null;
    createdAt: number;
  }>;
}

/** 导入端真正会写的那三张表。别的表只导出不导入，理由在 host 的 transfer 路由里写 */
export interface ImportInput {
  /** providerId 已经由宿主按网关名换算成这台机器上的 id（换不到的为 null） */
  bots: Array<ExportBot & { providerId: string | null }>;
  sessions: ExportSession[];
  messages: ExportMessage[];
  /**
   * 任务（含内联的步骤与产物）。可选：老包与直接调这个仓储的代码都没有这一项，
   * 按"空"处理就行——不导任务本来也不会写错任何东西。
   */
  taskRuns?: ExportTaskRun[];
}

export interface ImportOutcome {
  /** 每张表实际写入的行数 */
  imported: Record<string, number>;
  skipped: Array<{ table: string; reason: string; count: number }>;
}

/** 审计行 + 从会话反查出来的 Bot 名（会话之外调用的为 null） */
export type AuditRowWithBot = TransferSnapshot["audit"][number] & { botName: string | null };

interface NameRow {
  id: string;
  name: string;
}

export function createTransferRepo(db: Db) {
  return {
    /** 一次性读出导出需要的全部行。只在用户点「导出」时调用，不做缓存 */
    snapshot(): TransferSnapshot {
      const participants = allRows<TransferSnapshot["participants"][number]>(
        db,
        `SELECT session_id AS sessionId, agent_id AS agentId, joined_at AS joinedAt
           FROM session_participants ORDER BY joined_at ASC, agent_id ASC`,
      );

      const parts = allRows<{
        messageId: string;
        kind: "text" | "reasoning" | "tool_call" | "attachment" | "compaction";
        ordinal: number;
        content: string;
        createdAt: number;
      }>(
        db,
        `SELECT message_id AS messageId, kind, ordinal, content, created_at AS createdAt
           FROM message_parts ORDER BY ordinal ASC`,
      );
      const partsByMessage = new Map<string, typeof parts>();
      for (const part of parts) {
        const list = partsByMessage.get(part.messageId);
        if (list === undefined) partsByMessage.set(part.messageId, [part]);
        else list.push(part);
      }

      // 任务步骤与产物（0017 新增的两张表）。按 task_id 分好组再挂到任务上：
      // 一次读全表、在内存里归并，比给每条任务各查一次少走 N 次 SQL 往返
      const stepsByTask = new Map<string, ExportTaskStep[]>();
      for (const row of allRows<ExportTaskStep & { taskId: string }>(
        db,
        `SELECT task_id AS taskId, seq, tool_name AS toolName, label, status,
                started_at AS startedAt, finished_at AS finishedAt, note
           FROM task_steps ORDER BY task_id ASC, seq ASC`,
      )) {
        // 显式挑字段而不是解构掉 taskId：包里的步骤本来就不该带任务 id
        const step: ExportTaskStep = {
          seq: row.seq,
          toolName: row.toolName,
          label: row.label,
          status: row.status,
          startedAt: row.startedAt,
          finishedAt: row.finishedAt,
          note: row.note,
        };
        const list = stepsByTask.get(row.taskId);
        if (list === undefined) stepsByTask.set(row.taskId, [step]);
        else list.push(step);
      }
      const artifactsByTask = new Map<string, ExportTaskArtifact[]>();
      for (const row of allRows<ExportTaskArtifact & { taskId: string }>(
        db,
        `SELECT task_id AS taskId, path, bytes, created_at AS createdAt
           FROM task_artifacts ORDER BY task_id ASC, created_at ASC, id ASC`,
      )) {
        const artifact: ExportTaskArtifact = { path: row.path, bytes: row.bytes, createdAt: row.createdAt };
        const list = artifactsByTask.get(row.taskId);
        if (list === undefined) artifactsByTask.set(row.taskId, [artifact]);
        else list.push(artifact);
      }

      // 消息按 (会话, seq) 排：导出包里读起来就是一段连续的对话，而不是一张乱序表
      const messages = allRows<{
        id: string;
        sessionId: string;
        role: "user" | "assistant" | "system";
        seq: number;
        authorAgentId: string | null;
        delegatedByAgentId: string | null;
        delegationReason: string | null;
        createdAt: number;
        completedAt: number | null;
      }>(
        db,
        `SELECT id, session_id AS sessionId, role, seq, author_agent_id AS authorAgentId,
                delegated_by_agent_id AS delegatedByAgentId, delegation_reason AS delegationReason,
                created_at AS createdAt, completed_at AS completedAt
           FROM messages ORDER BY session_id ASC, seq ASC`,
      ).map((message) => ({
        ...message,
        parts: (partsByMessage.get(message.id) ?? []).map(({ kind, ordinal, content, createdAt }) => ({
          kind,
          ordinal,
          content,
          createdAt,
        })),
      }));

      return {
        agents: allRows<TransferSnapshot["agents"][number]>(
          db,
          `SELECT id, name, emoji, avatar, persona, model, provider_id AS providerId, tier,
                  created_at AS createdAt, updated_at AS updatedAt, deleted_at AS archivedAt
             FROM agents ORDER BY created_at ASC, rowid ASC`,
        ),
        sessions: allRows<TransferSnapshot["sessions"][number]>(
          db,
          `SELECT id, agent_id AS agentId, title, reply_policy AS replyPolicy,
                  created_at AS createdAt, updated_at AS updatedAt, deleted_at AS archivedAt
             FROM sessions ORDER BY created_at ASC, rowid ASC`,
        ),
        participants,
        messages,
        approvals: allRows<TransferSnapshot["approvals"][number]>(
          db,
          `SELECT session_id AS sessionId, agent_id AS agentId, tool_name AS toolName,
                  description, reason, args_preview AS argsPreview, status,
                  created_at AS createdAt, decided_at AS decidedAt
             FROM approvals ORDER BY created_at ASC, rowid ASC`,
        ),
        taskRuns: allRows<Omit<TransferSnapshot["taskRuns"][number], "steps" | "artifacts">>(
          db,
          `SELECT id, session_id AS sessionId, agent_id AS agentId, command, status,
                  created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt,
                  exit_code AS exitCode, output_bytes AS outputBytes
             FROM task_runs ORDER BY created_at ASC, rowid ASC`,
        ).map((task) => ({
          ...task,
          steps: stepsByTask.get(task.id) ?? [],
          artifacts: artifactsByTask.get(task.id) ?? [],
        })),
        audit: allRows<TransferSnapshot["audit"][number]>(
          db,
          `SELECT session_id AS sessionId, message_id AS messageId, tool_name AS toolName,
                  args_preview AS argsPreview, fingerprint, verdict, outcome, rule_id AS ruleId,
                  duration_ms AS durationMs, created_at AS createdAt
             FROM tool_audit ORDER BY created_at ASC, rowid ASC`,
        ),
      };
    },

    /**
     * 审计行 + 发起它的 Bot 名（审计 CSV 用）。
     *
     * tool_audit 自己只记 session_id：当时是谁在调工具要从会话的归属 Bot 反查。
     * 单独一个方法而不是复用 snapshot()：导出 CSV 时没必要把全部消息读进内存。
     */
    auditRows(): AuditRowWithBot[] {
      return allRows<AuditRowWithBot>(
        db,
        `SELECT t.session_id AS sessionId, t.message_id AS messageId, t.tool_name AS toolName,
                t.args_preview AS argsPreview, t.fingerprint, t.verdict, t.outcome,
                t.rule_id AS ruleId, t.duration_ms AS durationMs, t.created_at AS createdAt,
                a.name AS botName
           FROM tool_audit t
           LEFT JOIN sessions s ON s.id = t.session_id
           LEFT JOIN agents a ON a.id = s.agent_id
          ORDER BY t.created_at ASC, t.rowid ASC`,
      );
    },

    /**
     * 合并导入：只加不删，同名 Bot 跳过。
     *
     * 全程一个事务：任何一条 INSERT 失败（约束、磁盘满）都整体回滚，
     * 用户不会留下"一半的对话"。返回值里的每一行 skipped 都带原因，
     * 界面要能说出"为什么我的某个 Bot 没进来"。
     */
    importBundle(input: ImportInput): ImportOutcome {
      db.exec("BEGIN");
      try {
        // 已在用的 Bot 名字 → id。同名就不动用户现有的那只（硬约束：永不覆盖）
        const liveById = new Map<string, NameRow>();
        for (const row of allRows<NameRow>(db, "SELECT id, name FROM agents WHERE deleted_at IS NULL")) {
          liveById.set(row.name, row);
        }
        // 已归档的同名 Bot：会话可以挂过去（历史归属比"必须是活的 Bot"更重要），但也不改它
        const archivedByName = new Map<string, NameRow>();
        for (const row of allRows<NameRow>(
          db,
          "SELECT id, name FROM agents WHERE deleted_at IS NOT NULL ORDER BY created_at ASC",
        )) {
          if (!archivedByName.has(row.name)) archivedByName.set(row.name, row);
        }

        const botIdByName = new Map<string, string>();
        for (const [name, row] of liveById) botIdByName.set(name, row.id);

        const imported = {
          bots: 0,
          sessions: 0,
          messages: 0,
          messageParts: 0,
          taskRuns: 0,
          taskSteps: 0,
          taskArtifacts: 0,
        };
        let skippedBots = 0;

        const insertBot = db.prepare(
          `INSERT INTO agents (id, name, emoji, avatar, persona, model, provider_id, tier, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const bot of input.bots) {
          if (liveById.has(bot.name)) {
            skippedBots += 1;
            continue;
          }
          const id = newId();
          insertBot.run(
            id,
            bot.name,
            bot.emoji,
            // upload: 的头像图不在包里，导入后只会变成裂图；退回 emoji 至少是完整的
            bot.avatar !== null && bot.avatar.startsWith("preset:") ? bot.avatar : null,
            bot.persona,
            bot.model,
            bot.providerId,
            bot.tier,
            bot.createdAt,
            bot.updatedAt,
          );
          botIdByName.set(bot.name, id);
          imported.bots += 1;
        }

        const sessionExists = db.prepare("SELECT 1 AS ok FROM sessions WHERE id = ?");
        const insertSession = db.prepare(
          "INSERT INTO sessions (id, agent_id, title, reply_policy, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        );
        const insertParticipant = db.prepare(
          "INSERT OR IGNORE INTO session_participants (session_id, agent_id, joined_at) VALUES (?, ?, ?)",
        );

        // 包里的会话 id → 实际写进库的 id；消息靠它找到自己的会话
        const sessionIdMap = new Map<string, string>();
        let skippedSessions = 0;

        for (const session of input.sessions) {
          const botId =
            botIdByName.get(session.botName) ?? archivedByName.get(session.botName)?.id ?? null;
          if (botId === null) {
            // 找不到归属的 Bot 就不导这个会话：挂到别的 Bot 名下等于改写历史
            skippedSessions += 1;
            continue;
          }
          // id 冲突（同一台机器导第二次、或两台机器导同一份）就换一个新 id：
          // 直接复用会把两段对话叠进同一个会话，序号还会撞 UNIQUE(session_id, seq)
          const targetId = sessionExists.get(session.id) === undefined ? session.id : newId();
          // 老包没有 replyPolicy：按产品默认 all（与迁移后的老会话同一个口径）
          insertSession.run(
            targetId,
            botId,
            session.title,
            session.replyPolicy ?? "all",
            session.createdAt,
            session.updatedAt,
          );
          sessionIdMap.set(session.id, targetId);

          const joinedAt = session.createdAt;
          for (const name of new Set([session.botName, ...session.participants])) {
            const participantId = botIdByName.get(name) ?? archivedByName.get(name)?.id;
            if (participantId !== undefined) insertParticipant.run(targetId, participantId, joinedAt);
          }
          imported.sessions += 1;
        }

        const messageExists = db.prepare("SELECT 1 AS ok FROM messages WHERE id = ?");
        const insertMessage = db.prepare(
          `INSERT INTO messages (id, session_id, role, seq, client_message_id, author_agent_id,
                                 delegated_by_agent_id, delegation_reason, created_at, completed_at)
           VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        );
        const insertPart = db.prepare(
          `INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        let skippedMessages = 0;

        for (const message of input.messages) {
          const sessionId = sessionIdMap.get(message.sessionId);
          if (sessionId === undefined) {
            // 会话没进来（归属 Bot 找不到），它的消息也不该单独落进来
            skippedMessages += 1;
            continue;
          }
          const messageId = messageExists.get(message.id) === undefined ? message.id : newId();
          const authorId =
            message.authorBotName === null
              ? null
              : (botIdByName.get(message.authorBotName) ??
                archivedByName.get(message.authorBotName)?.id ??
                null);
          // 委派者按名字换回本机 id；换不到（Bot 被硬删）就把整条委派信息记 null。
          // 不能因为一个历史作者丢掉这条消息，也不能挂到一个猜出来的 id 上
          const delegation = message.delegation ?? null;
          const delegatedById =
            delegation === null
              ? null
              : (botIdByName.get(delegation.byBotName) ??
                archivedByName.get(delegation.byBotName)?.id ??
                null);
          const delegationReason = delegation === null || delegatedById === null ? null : delegation.reason;
          insertMessage.run(
            messageId,
            sessionId,
            message.role,
            message.seq,
            authorId,
            delegatedById,
            delegationReason,
            message.createdAt,
            message.completedAt,
          );
          imported.messages += 1;

          for (const part of message.parts) {
            insertPart.run(newId(), messageId, part.kind, part.ordinal, part.content, part.createdAt);
            imported.messageParts += 1;
          }
        }

        // 任务与它的步骤 / 产物（0017 之后新增的两张表）。
        //
        // 为什么任务行也要导进来：步骤与产物挂在 task_runs 上，任务行不进库的话
        // 导完点开任务是空的——那正是这个支线要修的现象。
        // 任务 id 一律新生成（不像消息那样撞车才换）：id 不出现在包里，也没有任何跨引用
        // 指回它，复用旧 id 除了制造"两台机器同一条 id"之外没有好处。
        // job_id 是 UNIQUE 且指向**本机**的任务服务，必须换新，否则同一份包导第二次就撞。
        const insertTaskRun = db.prepare(
          `INSERT INTO task_runs (id, session_id, agent_id, job_id, command, status,
                                  created_at, started_at, finished_at, exit_code, output_bytes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insertTaskStep = db.prepare(
          `INSERT INTO task_steps (id, task_id, seq, message_id, tool_name, label, status,
                                   started_at, finished_at, note)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
        );
        const insertTaskArtifact = db.prepare(
          `INSERT INTO task_artifacts (id, task_id, path, bytes, created_at, message_id, expires_at)
           VALUES (?, ?, ?, ?, ?, NULL, ?)`,
        );
        let skippedTaskRuns = 0;
        let skippedTaskSteps = 0;
        let skippedTaskArtifacts = 0;

        for (const task of input.taskRuns ?? []) {
          const sessionId = sessionIdMap.get(task.sessionId);
          if (sessionId === undefined) {
            // 所属会话没进来（归属 Bot 找不到）：挂到别的会话下等于改写历史
            skippedTaskRuns += 1;
            skippedTaskSteps += task.steps?.length ?? 0;
            skippedTaskArtifacts += task.artifacts?.length ?? 0;
            continue;
          }
          const taskId = newId();
          insertTaskRun.run(
            taskId,
            sessionId,
            task.botName === null ? null : (botIdByName.get(task.botName) ?? archivedByName.get(task.botName)?.id ?? null),
            newId(),
            task.command,
            // "运行中"是导出那台机器上的事实：这里没有那个进程，照抄会让界面永远转圈
            task.status === "running" ? "interrupted" : task.status,
            task.createdAt,
            task.startedAt,
            task.finishedAt,
            task.exitCode,
            task.outputBytes,
          );
          imported.taskRuns += 1;

          for (const step of task.steps ?? []) {
            insertTaskStep.run(
              newId(),
              taskId,
              step.seq,
              step.toolName,
              step.label,
              step.status,
              step.startedAt,
              step.finishedAt,
              step.note,
            );
            imported.taskSteps += 1;
          }
          for (const artifact of task.artifacts ?? []) {
            insertTaskArtifact.run(
              newId(), taskId, artifact.path, artifact.bytes, artifact.createdAt,
              artifact.createdAt + DEFAULT_ARTIFACT_RETENTION_DAYS * DAY_MS,
            );
            imported.taskArtifacts += 1;
          }
        }

        db.exec("COMMIT");

        const skipped: ImportOutcome["skipped"] = [];
        if (skippedBots > 0) {
          skipped.push({
            table: "bots",
            reason: "同名 Bot 已存在，保留你原来那只（人格没被改）",
            count: skippedBots,
          });
        }
        if (skippedSessions > 0) {
          skipped.push({ table: "sessions", reason: "导出包里没有这个会话对应的 Bot", count: skippedSessions });
        }
        if (skippedMessages > 0) {
          skipped.push({ table: "messages", reason: "所属会话没能导入", count: skippedMessages });
        }
        if (skippedTaskRuns > 0) {
          skipped.push({ table: "taskRuns", reason: "所属会话没能导入", count: skippedTaskRuns });
        }
        if (skippedTaskSteps > 0) {
          skipped.push({ table: "taskSteps", reason: "所属任务没能导入", count: skippedTaskSteps });
        }
        if (skippedTaskArtifacts > 0) {
          skipped.push({ table: "taskArtifacts", reason: "所属任务没能导入", count: skippedTaskArtifacts });
        }
        return { imported, skipped };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
