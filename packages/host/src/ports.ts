import type { MemoryHandle } from "@hibot/tools";
import type {
  createAgentsRepo,
  createAgentSkillsRepo,
  createApprovalsRepo,
  createAuditRepo,
  createGrantsRepo,
  createJournalRepo,
  createMessagesRepo,
  createPersonaRepo,
  createRulesRepo,
  createSessionsRepo,
  createTaskRunsRepo,
  createTurnPlansRepo,
} from "@hibot/store";

export type SessionsRepo = ReturnType<typeof createSessionsRepo>;
export type AgentsRepo = ReturnType<typeof createAgentsRepo>;
export type AgentSkillsRepo = ReturnType<typeof createAgentSkillsRepo>;
export type MessagesRepo = ReturnType<typeof createMessagesRepo>;
export type ApprovalsRepo = ReturnType<typeof createApprovalsRepo>;
export type GrantsRepo = ReturnType<typeof createGrantsRepo>;
export type AuditRepo = ReturnType<typeof createAuditRepo>;
export type PersonaRepo = ReturnType<typeof createPersonaRepo>;
/** 回合断点：等审批时落现场，进程重启后靠它续跑（HIB-064） */
export type JournalRepo = ReturnType<typeof createJournalRepo>;
/** 群聊回合计划：谁该回、已经回了谁，重启后据此补齐剩余参与者 */
export type TurnPlansRepo = ReturnType<typeof createTurnPlansRepo>;
/** 任务中心台账：后台命令跨重启的任务记录（HIB-066/067） */
export type TasksRepo = ReturnType<typeof createTaskRunsRepo>;
/** 定时规则（PRD E7）：到点自己干活的那张表 */
export type RulesRepo = ReturnType<typeof createRulesRepo>;

/** 记忆工具看得到的那个"已绑定到某个 Bot"的句柄（见 memory-routes 的 bindMemory） */
export type { MemoryHandle };
