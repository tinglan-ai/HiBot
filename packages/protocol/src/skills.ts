import { z } from "zod";

export const SkillInvalidReason = z.enum([
  "missing_skill_md", "missing_frontmatter", "bad_frontmatter", "missing_name", "name_mismatch", "empty_body", "body_too_large",
]);
export type SkillInvalidReason = z.infer<typeof SkillInvalidReason>;

export const SkillSummary = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  tags: z.string().array(),
  tools: z.string().array(),
  enabled: z.boolean().optional(),
  bodyBytes: z.number().int().nonnegative(),
  valid: z.boolean(),
  invalidReason: SkillInvalidReason.optional(),
  ignoredKeys: z.string().array().optional(),
  unknownTools: z.string().array().optional(),
  missingFile: z.boolean().optional(),
  path: z.string().optional(),
});
export type SkillSummary = z.infer<typeof SkillSummary>;

export const SkillList = z.object({ skills: SkillSummary.array() });
export type SkillList = z.infer<typeof SkillList>;

export const SkillDetail = SkillSummary.extend({
  body: z.string(),
  references: z.string().array(),
  path: z.string(),
});
export type SkillDetail = z.infer<typeof SkillDetail>;

/** POST /v1/skills/:id/enable enables or grants a skill and returns { enabled }.
 * DELETE /v1/skills/:id/enable revokes it and returns 204 with no response body.
 */
export const EnableSkillInput = z.object({ agentId: z.string().min(1), enabled: z.boolean() });
export type EnableSkillInput = z.infer<typeof EnableSkillInput>;

export const ImportSkillInput = z.object({
  files: z.array(z.object({ path: z.string().min(1), content: z.string() })).min(1).max(50),
});
export type ImportSkillInput = z.infer<typeof ImportSkillInput>;
