import { z } from "zod";
import { parseCron } from "./cron-pure.js";

/**
 * 定时规则（PRD E7「到点自己干活」）。
 *
 * 一条规则 = 「每天 9:00，给这个 Bot 发这句话」。到点宿主新建一个会话、发那句话、
 * 跑一整轮，结果进「需要你」或通知。这是"AI 同事"主动性的唯一来源。
 *
 * 时间一律用 ISO 字符串（不是 epoch ms）：cron 是"按墙上时间"算的东西，
 * 用户在界面上看到 "2026-11-28T09:00:00" 不必在心里做一次时区换算。
 * 存储侧（rules 表）也是 TEXT，协议与库同形，中间不多一层转换。
 *
 * 刻意没做的三件（PRD 里点了名，别顺手做）：
 * · 自然语言转 cron——那要真发一次模型请求，转错了用户看不出来，而写错的规则
 *   会安静地不跑。先让用户填 5 段，界面下面实时显示"下次运行：明天 09:00"。
 * · "观察模式"（让 Bot 自己决定什么时候干活）——语义太模糊，没有触发条件的东西
 *   只会让它在莫名其妙的时候打断用户。等真有用户提这个需求再说。
 * · 选时区——先按本机时区，nextRunAfter 连时区参数都不留（假接口比缺功能更糟）。
 */
export const RuleRunStatus = z.enum(["ok", "failed", "skipped"]);
export type RuleRunStatus = z.infer<typeof RuleRunStatus>;

export const Rule = z.object({
  id: z.string(),
  /** 这条规则跑在哪个 Bot 名下 */
  agentId: z.string(),
  /** 用户起的名字（「早报」）。它同时是定时回合的会话标题 */
  name: z.string(),
  /** 到点发给 Bot 的那句话 */
  prompt: z.string(),
  /** 5 段 cron：分 时 日 月 周（按本机时区） */
  cron: z.string(),
  enabled: z.boolean(),
  /** 最近一次开始运行的时间；null = 还没跑过 */
  lastRunAt: z.string().nullable(),
  lastStatus: RuleRunStatus.nullable(),
  /** 最近一次跑出来的会话；用户从列表点进去看结果 */
  lastSessionId: z.string().nullable(),
  /** 连续失败次数，成功清零 */
  failCount: z.number().int(),
  /** 自动暂停的原因（「连续 3 次失败」）；null = 没被自动暂停过 */
  pausedReason: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Rule = z.infer<typeof Rule>;

/**
 * 列表里的一行：规则本身 + 下一次什么时候跑。
 *
 * nextRunAt 由宿主现算（用的是调度器同一份 nextRunAfter），不让界面自己推：
 * 界面算出来和真正跑的时刻不一致时，用户会对着一句"明天 09:00"等不到任何反应。
 * 算不出来（4 年内一次都不触发）时是 null，界面据此说"这个时间永远不会到"。
 */
export const RuleSummary = Rule.extend({
  nextRunAt: z.string().nullable(),
});
export type RuleSummary = z.infer<typeof RuleSummary>;

export const RuleList = z.object({ rules: RuleSummary.array() });
export type RuleList = z.infer<typeof RuleList>;

/**
 * cron 校验。
 *
 * 错误文案是给人看的中文——它最终会出现在设置面板的输入框下面，
 * "invalid input" 那种话只会让用户换一种写法再试一次，而问题往往在最常见的那个地方：
 * 段数不对（有人写 6 段带秒），或者把 "每天9点" 这种自然语言直接填进来。
 */
const cronField = z.string().trim().superRefine((value, ctx) => {
  if (parseCron(value) !== null) return;
  ctx.addIssue({
    code: "custom",
    message: "cron 表达式看不懂。要 5 段：分 时 日 月 周，例如 \"0 9 * * *\" 是每天 9 点。",
  });
});

export const CreateRuleInput = z.object({
  agentId: z.string().min(1),
  name: z.string().trim().min(1).max(40),
  prompt: z.string().trim().min(1).max(2000),
  cron: cronField,
  /** 新建时默认启用：建了一条却默认关着，用户会以为没保存上 */
  enabled: z.boolean().optional(),
});
export type CreateRuleInput = z.infer<typeof CreateRuleInput>;

/**
 * 局部更新：只改传了的字段。
 *
 * 至少要有一项，否则一个空 PATCH 会返回 200 + 原样数据，用户以为改动生效了
 * （比如他以为清空了 prompt，其实什么都没发生）。
 */
export const UpdateRuleInput = z
  .object({
    name: z.string().trim().min(1).max(40).optional(),
    prompt: z.string().trim().min(1).max(2000).optional(),
    cron: cronField.optional(),
    /**
     * 停用/启用。
     *
     * 重新启用会清掉 pausedReason 与 failCount（宿主做）：用户手动打开一条被自动暂停的规则，
     * 意思就是"再给它三次机会"；不清零的话它跑失败一次就又停了，用户会觉得开关坏了。
     */
    enabled: z.boolean().optional(),
  })
  .refine(
    (value) =>
      value.name !== undefined ||
      value.prompt !== undefined ||
      value.cron !== undefined ||
      value.enabled !== undefined,
    { message: "至少要改一项：名字、那句话、cron 或启用状态。" },
  );
export type UpdateRuleInput = z.infer<typeof UpdateRuleInput>;

/** 立即运行一次的结果：只要会话 id，界面据此跳过去看它跑成什么样 */
export const RuleRunResult = z.object({ sessionId: z.string() });
export type RuleRunResult = z.infer<typeof RuleRunResult>;

/**
 * cron 纯函数从这里再导出一次，宿主只要 import 一个模块。
 *
 * 它们真正的定义在 ./cron-pure.ts：那个文件不带 zod，渲染器通过 `@hibot/protocol/pure`
 * 也能拿到，于是"界面预览的下次时间"和"宿主真正跑的时间"永远是同一份算法。
 */
export {
  RULE_MISS_THRESHOLD_MS,
  describeCron,
  isMissedTooLong,
  nextRunAfter,
  parseCron,
  type CronSpec,
} from "./cron-pure.js";
