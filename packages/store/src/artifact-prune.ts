import { isAbsolute, relative, resolve, sep } from "node:path";
import type { TaskArtifactRow } from "./task-steps.js";
import type { TaskRunStatus } from "./tasks.js";

export const DEFAULT_ARTIFACT_RETENTION_DAYS = 30;
export const DAY_MS = 86_400_000;

export function planArtifactPrune(
  rows: readonly Pick<TaskArtifactRow, "id" | "taskId" | "path" | "createdAt" | "expiresAt" | "retained" | "deletedAt">[],
  { now, retentionDays = DEFAULT_ARTIFACT_RETENTION_DAYS, taskStatus, managedRoot }: {
    now: number;
    retentionDays?: number;
    taskStatus: (taskId: string) => TaskRunStatus | undefined;
    managedRoot?: string;
  },
): { markIds: string[]; deletePaths: string[] } {
  const markIds: string[] = [];
  const deletePaths = new Set<string>();
  for (const row of rows) {
    if (row.retained || row.deletedAt !== null) continue;
    const expiresAt = row.expiresAt ?? row.createdAt + retentionDays * DAY_MS;
    if (!(expiresAt <= now)) continue;
    const status = taskStatus(row.taskId);
    if (status !== "done" && status !== "failed" && status !== "killed") continue;

    markIds.push(row.id);
    // ponytail: lexical candidates only. A future disk cleaner must verify the real path too.
    if (managedRoot && isAbsolute(managedRoot) && isAbsolute(row.path)) {
      const path = resolve(row.path);
      const fromRoot = relative(managedRoot, path);
      if (fromRoot && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot)) {
        deletePaths.add(path);
      }
    }
  }
  return { markIds, deletePaths: [...deletePaths] };
}
