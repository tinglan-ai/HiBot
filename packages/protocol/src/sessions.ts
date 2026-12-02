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
export const SearchScope = z.enum(["messages", "titles", "all"]);
export type SearchScope = z.infer<typeof SearchScope>;
export const SessionTitleHit = z.object({ sessionId: z.string(), title: z.string(), score: z.number() });
export const SearchResponseWithTitles = SearchResponse.extend({ sessions: z.array(SessionTitleHit).optional() });

/**
 * 一条回复是"被谁委派"来的（多智能体协作）。
 *
 * byName 由宿主在读出时解析：Bot 改过名之后，历史消息上的"由谁委派"应该跟着
 * 显示现在的名字，而不是把当年那个名字冻进库。reason 是发起委派那条消息的
 * 一段摘录，界面上点开就能看到"为什么叫我"。
 */
export const MessageDelegation = z.object({
  byAgentId: z.string(),
  byName: z.string(),
  reason: z.string(),
});
export type MessageDelegation = z.infer<typeof MessageDelegation>;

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
      /**
       * 这条回复是被哪位同事委派出来的。缺省/null = 不是委派（旧宿主不报这个字段）。
       * 可选而不是必填：升级前写下的历史没有这一列，读旧会话不该因此整页失败。
       */
      delegation: MessageDelegation.nullable().optional(),
      parts: z.array(
        z.object({
          id: z.string(),
          kind: z.enum(["text", "reasoning", "tool_call", "attachment", "compaction"]),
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

/**
 * 群聊摘要（M3）。
 *
 * 群聊聊了几十轮之后，"这个群聊了什么、定下了什么"没人说得出来。
 * 摘要由模型生成、可手动刷新、落库复用：一个会话只留最新一份。
 */
export const GroupSummary = z.object({
  sessionId: z.string(),
  /** 一句话总述 */
  text: z.string(),
  /** 要点。降级（模型没按 JSON 回）时是空数组，界面上就只有那句话 */
  points: z.array(z.string()),
  /**
   * 这份摘要覆盖到会话里的哪条消息（messages.seq）。
   *
   * 存 seq 而不是时间戳：同一毫秒落库的两条消息时间戳相同，比时间会漏判
   * "之后还有几条新的"。
   */
  coveredSeq: z.number().int(),
  /** 生成时间（epoch ms） */
  createdAt: z.number().int(),
  /** 生成用的模型名 */
  model: z.string(),
  /**
   * true = 模型没按约定的 JSON 回，text 是它的原话、points 是空的。
   *
   * 这不是失败：用户至少能读到那段话，界面据此提一句"这次格式没对上"，
   * 但绝不显示"摘要失败"——那等于把他本来读得到的东西也一起藏了。
   */
  degraded: z.boolean(),
});
export type GroupSummary = z.infer<typeof GroupSummary>;

/**
 * 摘要接口（GET 读 / POST 生成）共用的响应形状。
 *
 * staleCount 是宿主算好的"覆盖点之后还有几条消息"：界面自己数要再拉一次消息列表，
 * 而这两个数必须出自同一次读取，否则会出现"摘要说已最新，旁边却提示还有 3 条"。
 */
export const GroupSummaryResponse = z.object({
  /** 还没有摘要时为 null——"没总结过"是一个合法状态，不是 404 */
  summary: GroupSummary.nullable(),
  /** coveredSeq 之后的消息条数；没有摘要时为 0 */
  staleCount: z.number().int(),
});
export type GroupSummaryResponse = z.infer<typeof GroupSummaryResponse>;
