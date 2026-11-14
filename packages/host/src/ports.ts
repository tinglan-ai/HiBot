import type {
  createAgentsRepo,
  createApprovalsRepo,
  createAuditRepo,
  createGrantsRepo,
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
