import { z } from "zod";
import { allRows, getRow, type Db } from "./db.js";
import { newId } from "./ids.js";

/**
 * 回合断点：一个回合停在"等用户批工具调用"那一刻的完整现场（HIB-064）。
 *
 * 存在库里而不是内存，是因为要跨进程：宿主重启后用户的决定还得有地方落地。
 * 断点里必须带齐续跑需要的东西——上下文、剩下的调用、剩下的轮数、作者与群成员，
 * 少一样续跑就只能猜，而猜出来的上下文会把模型带到一个它没经历过的处境里。
 */
export interface ToolCallSnapshot {
  id: string;
  name: string;
  /** 模型给的 JSON 原文，不在这里解析：执行前还要按工具 schema 校验一遍 */
  arguments: string;
}

/** 模型上下文的一条。形状与 @hibot/llm 的 ChatMessage 一致，但 store 不依赖 llm 包。 */
export interface ChatMessageSnapshot {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCalls?: ToolCallSnapshot[];
  toolCallId?: string;
}

export interface ParticipantSnapshot {
  id: string;
  name: string;
}

export interface JournalActiveSkill {
  id: string;
  tools: string[];
}

export interface JournalRow {
  id: string;
  sessionId: string;
  /** 发起这次调用的 Bot；历史数据可能没有 */
  agentId: string | null;
  messageId: string;
  toolPartId: string;
  approvalId: string;
  toolCallId: string;
  toolName: string;
  arguments: string;
  pendingCalls: ToolCallSnapshot[];
  chatMessages: ChatMessageSnapshot[];
  remainingRounds: number;
  userText: string;
  requestedTools: string[];
  authorName: string;
  /**
   * 群聊参与者；单聊为 null。
   *
   * 这里只是"群里有哪些人"，用于历史署名；"这一轮谁已经回完、还剩谁"由
   * turn_plans 单独维护（journal 只描述挂起的这一只 Bot 的现场）。
   */
  participants: ParticipantSnapshot[] | null;
  /**
   * 这一轮的文件改动归到哪个 run（B0）。
   *
   * 续跑必须用同一个值：不存的话，重启后续跑的那次工具调用会落进另一个 run，
   * 同一轮的文件改动被劈成两组，用户点一次「撤销这一轮」只回滚一半。
   * 0028 之前的老断点没有这一列，读回 null，续跑时按新的一轮处理。
   */
  runId: string | null;
  activeSkill?: JournalActiveSkill;
  createdAt: number;
}

export interface JournalInput {
  sessionId: string;
  agentId: string | null;
  messageId: string;
  toolPartId: string;
  approvalId: string;
  toolCallId: string;
  toolName: string;
  arguments: string;
  pendingCalls: readonly ToolCallSnapshot[];
  chatMessages: readonly ChatMessageSnapshot[];
  remainingRounds: number;
  userText: string;
  requestedTools: readonly string[];
  authorName: string;
  participants: readonly ParticipantSnapshot[] | null;
  /** 这一轮的 run_id（B0）。老调用方不传就是 null：断点仍能续跑，只是不接进文件历史 */
  runId?: string | null;
  activeSkill?: JournalActiveSkill;
}

interface RawJournal {
  id: string;
  session_id: string;
  agent_id: string | null;
  message_id: string;
  tool_part_id: string;
  approval_id: string;
  tool_call_id: string;
  tool_name: string;
  arguments: string;
  pending_calls: string;
  chat_messages: string;
  remaining_rounds: number;
  user_text: string;
  requested_tools: string;
  author_name: string;
  participants: string | null;
  run_id: string | null;
  active_skill: string | null;
  created_at: number;
}

const ToolCallShape = z.object({ id: z.string(), name: z.string(), arguments: z.string() });

const ChatMessageShape = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.string(),
  toolCalls: z.array(ToolCallShape).optional(),
  toolCallId: z.string().optional(),
});

const ParticipantShape = z.object({ id: z.string(), name: z.string() });
const JournalActiveSkillShape = z.object({ id: z.string(), tools: z.array(z.string()) });

/**
 * 解析 JSON 列。
 *
 * 失败必须抛错，不能返回半条断点：续跑会拿它去执行真实副作用（删文件、跑命令），
 * 上下文缺一条就可能让模型把"已经执行过"当成"还没执行"再调一次。
 * 报错里带上断点 id 与列名，排障时不用猜是哪一行坏了。
 */
function parseColumn<T>(raw: string, shape: z.ZodType<T>, journalId: string, column: string): T {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `回合断点 ${journalId} 的 ${column} 不是合法 JSON，续跑需要完整现场，不能降级处理。`,
      { cause: error },
    );
  }
  const parsed = shape.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(根)"}: ${i.message}`).join("；");
    throw new Error(`回合断点 ${journalId} 的 ${column} 结构不对：${issues}`);
  }
  return parsed.data;
}

const toRow = (r: RawJournal): JournalRow => ({
  id: r.id,
  sessionId: r.session_id,
  agentId: r.agent_id ?? null,
  messageId: r.message_id,
  toolPartId: r.tool_part_id,
  approvalId: r.approval_id,
  toolCallId: r.tool_call_id,
  toolName: r.tool_name,
  arguments: r.arguments,
  pendingCalls: parseColumn(r.pending_calls, z.array(ToolCallShape), r.id, "pending_calls"),
  chatMessages: parseColumn(r.chat_messages, z.array(ChatMessageShape), r.id, "chat_messages").map((m) => ({
    role: m.role,
    content: m.content,
    ...(m.toolCalls !== undefined ? { toolCalls: m.toolCalls } : {}),
    ...(m.toolCallId !== undefined ? { toolCallId: m.toolCallId } : {}),
  })),
  remainingRounds: r.remaining_rounds,
  userText: r.user_text,
  requestedTools: parseColumn(r.requested_tools, z.array(z.string()), r.id, "requested_tools"),
  authorName: r.author_name,
  participants:
    r.participants === null
      ? null
      : parseColumn(r.participants, z.array(ParticipantShape), r.id, "participants"),
  runId: r.run_id ?? null,
  ...(r.active_skill === null
    ? {}
    : { activeSkill: parseColumn(r.active_skill, JournalActiveSkillShape, r.id, "active_skill") }),
  createdAt: r.created_at,
});

export function createJournalRepo(db: Db) {
  return {
    create(input: JournalInput): JournalRow {
      const id = newId();
      db.prepare(
        `INSERT INTO turn_journal (id, session_id, agent_id, message_id, tool_part_id, approval_id, tool_call_id,
                                   tool_name, arguments, pending_calls, chat_messages, remaining_rounds,
                                   user_text, requested_tools, author_name, participants, run_id, active_skill, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.sessionId,
        input.agentId,
        input.messageId,
        input.toolPartId,
        input.approvalId,
        input.toolCallId,
        input.toolName,
        input.arguments,
        JSON.stringify(input.pendingCalls),
        JSON.stringify(input.chatMessages),
        input.remainingRounds,
        input.userText,
        JSON.stringify(input.requestedTools),
        input.authorName,
        input.participants === null ? null : JSON.stringify(input.participants),
        input.runId ?? null,
        input.activeSkill === undefined
          ? null
          : JSON.stringify({ id: input.activeSkill.id, tools: [...input.activeSkill.tools] }),
        Date.now(),
      );
      return this.get(id) as JournalRow;
    },

    get(id: string): JournalRow | undefined {
      const raw = getRow<RawJournal>(db, "SELECT * FROM turn_journal WHERE id = ?", id);
      return raw ? toRow(raw) : undefined;
    },

    /** 决定到达时按审批找断点：审批 id 才是外部唯一知道的那个 id */
    getByApproval(approvalId: string): JournalRow | undefined {
      const raw = getRow<RawJournal>(db, "SELECT * FROM turn_journal WHERE approval_id = ?", approvalId);
      return raw ? toRow(raw) : undefined;
    },

    listBySession(sessionId: string): JournalRow[] {
      return allRows<RawJournal>(
        db,
        "SELECT * FROM turn_journal WHERE session_id = ? ORDER BY created_at ASC",
        sessionId,
      ).map(toRow);
    },

    /** 启动恢复要扫全表：决定已经落定但工具还没执行的断点，谁也不属于了 */
    listAll(): JournalRow[] {
      return allRows<RawJournal>(db, "SELECT * FROM turn_journal ORDER BY created_at ASC").map(toRow);
    },

    delete(id: string): boolean {
      const result = db.prepare("DELETE FROM turn_journal WHERE id = ?").run(id);
      return Number(result.changes ?? 0) > 0;
    },

    /**
     * 这次调用真的执行完（或确定不执行）之后才调它。
     *
     * 不能在"决定刚到"时删：批准之后、工具执行之前进程被杀，审批是 approved、
     * 断点却没了，操作就永远不执行。拒绝/复核失败/超时这些不会再执行的出口可以删。
     */
    deleteByApproval(approvalId: string): boolean {
      const result = db.prepare("DELETE FROM turn_journal WHERE approval_id = ?").run(approvalId);
      return Number(result.changes ?? 0) > 0;
    },

    /** 会话被删时整批清掉：会话都不在了，断点续跑只会骚扰用户 */
    deleteBySession(sessionId: string): number {
      const result = db.prepare("DELETE FROM turn_journal WHERE session_id = ?").run(sessionId);
      return Number(result.changes ?? 0);
    },
  };
}
