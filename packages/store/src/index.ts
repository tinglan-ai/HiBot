import { fileURLToPath } from "node:url";

export { openDb, schemaVersion, type Db } from "./db.js";
export { migrate, type MigrationResult } from "./migrate.js";
export { planArtifactPrune } from "./artifact-prune.js";
export {
  createApprovalsRepo,
  createGrantsRepo,
  type ApprovalRow,
  type ApprovalStatus,
  type GrantRow,
  type GrantScope,
} from "./approvals.js";
export {
  createAuditRepo,
  type AuditInput,
  type AuditOutcome,
  type AuditRow,
  type AuditVerdict,
} from "./audit.js";
export { createAgentsRepo, type AgentRow, type AgentTier } from "./agents.js";
export { createAgentSkillsRepo, type AgentSkillRow, type AgentSkillsRepo } from "./agent-skills.js";
export {
  createJournalRepo,
  type ChatMessageSnapshot,
  type JournalInput,
  type JournalActiveSkill,
  type JournalRow,
  type ParticipantSnapshot,
  type ToolCallSnapshot,
} from "./journal.js";
export { createPersonaRepo, type PersonaVersionRow } from "./persona.js";
export {
  createTaskRunsRepo,
  type TaskListKind,
  type TaskRunInput,
  type TaskRunRow,
  type TaskRunStatus,
  type TaskRunTerminalStatus,
} from "./tasks.js";
export {
  createTaskStepsRepo,
  type TaskArtifactInput,
  type TaskArtifactRow,
  type TaskStepInput,
  type TaskStepRow,
  type TaskStepStatus,
} from "./task-steps.js";
export {
  createUsageRepo,
  type UsageEventInput,
  type UsageEventRow,
  type UsageProviderModelRow,
} from "./usage.js";
export {
  createGroupSummariesRepo,
  type GroupSummaryInput,
  type GroupSummaryRow,
} from "./group-summary.js";
export {
  createTransferRepo,
  type AuditRowWithBot,
  type ImportInput,
  type ImportOutcome,
  type TransferSnapshot,
} from "./transfer.js";
export { newId } from "./ids.js";
export {
  createRulesRepo,
  type CreateRuleRowInput,
  type RuleRow,
  type RuleRunStatus,
  type RulesRepo,
} from "./rules.js";
export {
  createFileSnapshotsRepo,
  type FileSnapshotInput,
  type FileSnapshotKind,
  type FileSnapshotRow,
  type FileSnapshotsRepo,
} from "./file-history.js";
export { createSessionsRepo, type SessionRow } from "./sessions.js";
export { createTurnPlansRepo, type TurnPlanRow, type TurnPlanStatus } from "./turn-plans.js";
export {
  createMessagesRepo,
  type ActiveCompaction,
  type MessagePage,
  type MessageRow,
  type PartRow,
  type Role,
  type PartKind,
  type SearchHitRow,
} from "./messages.js";

export {
  createMemoryService,
  type MemoryService,
  type MemoryStore,
} from "./memory.js";
export { similarity } from "./memory.js";

/** 迁移文件目录（相对本包解析，宿主直接用它，不猜路径）。 */
export function defaultMigrationsDir(): string {
  // 必须用 fileURLToPath：URL.pathname 是百分号编码的，
  // 项目路径含中文时会变成 %E9%A1%B9%E7%9B%AE 这种，直接当路径用会 ENOENT。
  return fileURLToPath(new URL("../migrations", import.meta.url));
}
