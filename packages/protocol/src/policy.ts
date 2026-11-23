import { z } from "zod";

/**
 * 公司策略（M4「公司落地」）。
 *
 * 由 IT 把 policy.json 放到数据目录（<HIBOT_HOME>/policy.json），**用户改不了**。
 * 个人版没有这个文件，一切照旧——locked 为 false 时下面每一项都是"不限制"。
 *
 * 设计上唯一值得注意的是**坏文件的方向**：读不出来时不能当成"没有策略"，
 * 那等于公司刚下发的禁令因为一个逗号写错就失效了。读不出来 = 锁死成只读 + 明说原因
 * （见 host/src/policy.ts）。
 */
/**
 * 每一项都有默认值：IT 下发时只写他关心的那几项（比如只写 disabledTools），
 * 没写的按"不限制"处理。要求他把每一项都写全，等于逼人在不需要的字段上犯错。
 */
export const AgentPolicy = z.object({
  /** 有没有生效中的策略文件。false 时下面全是空的/不限制 */
  locked: z.boolean(),
  /**
   * 被禁用的工具名。
   *
   * 两个生效点：既不出现在工具表里（模型看不见），也会在真被调用时直接 deny
   * （模型幻觉出一个工具名的时候，不能靠"它没被投喂"来兜底）。
   */
  disabledTools: z.array(z.string()).default([]),
  /** 模型白名单；空数组 = 不限制 */
  modelAllowlist: z.array(z.string()).default([]),
  /** 预算硬上限：与用户自己设的取**更严**的那个；null = 不限制 */
  budgetCap: z
    .object({
      dailyTokens: z.number().int().positive().nullable(),
      dailyUsd: z.number().nonnegative().nullable(),
      taskTokens: z.number().int().positive().nullable(),
    })
    .nullable()
    .default(null),
  /** 档位上限：与用户自己选的取**更严**的那个；null = 不限制 */
  tierCeiling: z.enum(["readonly", "workspace", "full"]).nullable().default(null),
  /**
   * 策略文件读失败的原因（null = 正常）。
   *
   * 界面要能显示它：用户"为什么突然只能看了"必须有答案，否则他会以为应用坏了。
   */
  error: z.string().nullable(),
});
export type AgentPolicy = z.infer<typeof AgentPolicy>;

/** 没有策略时的形状。个人用户看到的就是它 */
export const NO_POLICY: AgentPolicy = {
  locked: false,
  disabledTools: [],
  modelAllowlist: [],
  budgetCap: null,
  tierCeiling: null,
  error: null,
};

/** 策略文件名（放数据目录下） */
export const POLICY_FILE_NAME = "policy.json";
