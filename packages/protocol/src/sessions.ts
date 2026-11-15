import { z } from "zod";

/**
 * 重命名会话。
 *
 * 自动标题只在首条消息时起一次，之后用户想改就得有入口。
 * 先 trim 再判长度：全是空格的名字等于没名字，但它能通过 min(1)。
 */
export const RenameSessionInput = z.object({
  title: z.string().trim().min(1).max(100),
});
export type RenameSessionInput = z.infer<typeof RenameSessionInput>;

/**
 * 一条消息搜索命中。
 *
 * 用户的原话是"我记得它说过什么，但找不到在哪"——所以命中要带会话与片段，
 * 点一下能直接跳过去。
 */
export const SearchHit = z.object({
  sessionId: z.string(),
  agentId: z.string(),
  /** 会话标题；没起过名的是 null */
  title: z.string().nullable(),
  messageId: z.string(),
  role: z.enum(["user", "assistant", "system"]),
  /** 命中位置前后各一小段，前端直接显示，不需要自己再截 */
  snippet: z.string(),
  /** 这条消息的作者（群聊里搜到的是谁说的）；用户消息为 null */
  authorAgentId: z.string().nullable(),
  createdAt: z.number().int(),
});
export type SearchHit = z.infer<typeof SearchHit>;

export const SearchResponse = z.object({ hits: z.array(SearchHit) });
export type SearchResponse = z.infer<typeof SearchResponse>;
