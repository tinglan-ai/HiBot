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
  /**
   * 片段里该高亮的位置：相对 snippet 的**码点**下标，左闭右开。
   *
   * 给的是区间而不是带标签的字符串——片段是用户/模型写进库的原文，
   * 服务端拼 <mark> 就得让前端 innerHTML，那是一条注入路径。
   * 码点而不是 UTF-16 下标：emoji 占两个单元，按下标切会切出半个代理对。
   */
  highlightRanges: z.array(z.tuple([z.number().int(), z.number().int()])),
  /** 这条消息的作者（群聊里搜到的是谁说的）；用户消息为 null */
  authorAgentId: z.string().nullable(),
  createdAt: z.number().int(),
});
export type SearchHit = z.infer<typeof SearchHit>;

export const SearchResponse = z.object({ hits: z.array(SearchHit) });
export type SearchResponse = z.infer<typeof SearchResponse>;

/**
 * 历史消息接口一页的响应。
 *
 * oldestSeq 是这一页第一条消息的 seq（空页为 null）：渲染器拿它当下一页的 before，
 * 不必给每条 MessageView 加 seq，也不用从时间戳反推——时间戳会重复、seq 不会。
 */
export const SessionMessagesResponse = z.object({
  messages: z.array(
    z.object({
      id: z.string(),
      sessionId: z.string(),
      role: z.enum(["user", "assistant", "system"]),
      /** 群聊里这条回复的作者；用户消息与升级前的历史为 null */
      authorAgentId: z.string().nullable(),
      createdAt: z.number().int(),
      /**
       * 会话内单调的序号。界面靠它做分页游标（before），重试接口靠它判断
       * "这条用户消息之后有没有已完成的回复"——比 created_at 可靠，同一毫秒
       * 落库的两条消息时间戳会相同。
       */
      seq: z.number().int(),
      /** 客户端幂等键：发送失败后要认出"这条其实已经收下了"。用户消息之外为 null */
      clientMessageId: z.string().nullable(),
      /** 回合收尾时间。null = 还在生成、或失败留下的半截回复（可以重新生成） */
      completedAt: z.number().int().nullable(),
      parts: z.array(
        z.object({
          id: z.string(),
          kind: z.enum(["text", "reasoning", "tool_call", "attachment"]),
          content: z.string(),
        }),
      ),
    }),
  ),
  /** 这一页之前还有更早的消息（limit+1 探测，不做 COUNT） */
  hasMore: z.boolean(),
  /** 本页第一条的 seq；空页为 null */
  oldestSeq: z.number().int().nullable(),
});
export type SessionMessagesResponse = z.infer<typeof SessionMessagesResponse>;
