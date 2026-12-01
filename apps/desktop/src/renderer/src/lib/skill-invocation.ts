import type { SkillSummary } from "@hibot/protocol";

export interface SkillInvocationRange {
  query: string;
  end: number;
}

/** 仅识别输入框开头的 /id 前缀；路径、正文中的斜杠不会触发候选。 */
export function skillInvocationQueryAt(text: string, caret: number): SkillInvocationRange | null {
  const end = Math.max(0, Math.min(caret, text.length));
  if (end !== text.length) return null;
  const match = /^\/([a-z0-9-]*)$/iu.exec(text.slice(0, end));
  return match === null ? null : { query: match[1] ?? "", end };
}

export function matchSkillTargets(
  skills: readonly Pick<SkillSummary, "id" | "name" | "description">[],
  query: string,
): Array<Pick<SkillSummary, "id" | "name" | "description">> {
  const prefix = query.trim().toLowerCase();
  return skills.filter((skill) => skill.id.toLowerCase().startsWith(prefix));
}

export function applySkillInvocation(
  text: string,
  range: SkillInvocationRange,
  id: string,
): { text: string; caret: number } {
  const inserted = `/${id} `;
  return { text: inserted + text.slice(range.end), caret: inserted.length };
}
