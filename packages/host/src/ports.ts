import type {
  createApprovalsRepo,
  createAuditRepo,
  createGrantsRepo,
  createMessagesRepo,
  createSessionsRepo,
} from "@hibot/store";

export type SessionsRepo = ReturnType<typeof createSessionsRepo>;
export type MessagesRepo = ReturnType<typeof createMessagesRepo>;
export type ApprovalsRepo = ReturnType<typeof createApprovalsRepo>;
export type GrantsRepo = ReturnType<typeof createGrantsRepo>;
export type AuditRepo = ReturnType<typeof createAuditRepo>;
