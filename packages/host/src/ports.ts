import type { createMessagesRepo, createSessionsRepo } from "@hibot/store";

export type SessionsRepo = ReturnType<typeof createSessionsRepo>;
export type MessagesRepo = ReturnType<typeof createMessagesRepo>;
