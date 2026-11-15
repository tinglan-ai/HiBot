import { z } from "zod";

/**
 * 说话式改写人格的契约。
 *
 * 单独放一个文件而不是并进 agents.ts：这是"让模型重写一份草稿"的请求，
 * 不是 Bot 的增删改查；两者放一起会让 agents.ts 同时承担两种变更节奏。
 *
 * 上限与 Agent 人格的上限一致（4000 字）：改写结果要能原样存回同一个人格字段，
 * 不然模型改出来的东西连"保存"这一步都过不了。
 */
export const RewritePersonaInput = z.object({
  persona: z.string().max(4000),
  // 先 trim 再判空：全是空格的要求表达不了"想让它怎么改"
  instruction: z.string().trim().min(1).max(500),
});
export type RewritePersonaInput = z.infer<typeof RewritePersonaInput>;

/**
 * 改写结果。只是草稿建议：宿主不落库，用户点保存才写进 Bot。
 */
export const RewritePersonaResult = z.object({
  persona: z.string().min(1).max(4000),
});
export type RewritePersonaResult = z.infer<typeof RewritePersonaResult>;
