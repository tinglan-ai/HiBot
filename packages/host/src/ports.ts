import type {
  createAgentsRepo,
  createApprovalsRepo,
  createAuditRepo,
  createGrantsRepo,
  createJournalRepo,
  createMessagesRepo,
  createPersonaRepo,
  createSessionsRepo,
} from "@hibot/store";

export type SessionsRepo = ReturnType<typeof createSessionsRepo>;
export type AgentsRepo = ReturnType<typeof createAgentsRepo>;
export type MessagesRepo = ReturnType<typeof createMessagesRepo>;
export type ApprovalsRepo = ReturnType<typeof createApprovalsRepo>;
export type GrantsRepo = ReturnType<typeof createGrantsRepo>;
export type AuditRepo = ReturnType<typeof createAuditRepo>;
export type PersonaRepo = ReturnType<typeof createPersonaRepo>;
/** 回合断点：等审批时落现场，进程重启后靠它续跑（HIB-064） */
export type JournalRepo = ReturnType<typeof createJournalRepo>;
