import type { CreateAgentInput } from "@hibot/protocol";

/** 8 个预设头像。真做 SVG 头像是 HIB-050a 的事，这里先给能一眼分人的几个角色脸。 */
export const BOT_EMOJIS = ["🤖", "🧠", "✍️", "🔧", "🔍", "📣", "📊", "🎨"] as const;

/** 一键人格模板。写具体动作和边界，不写"专业高效"这种谁都能贴的形容词。 */
export const PERSONA_TEMPLATES: ReadonlyArray<{ label: string; text: string }> = [
  {
    label: "助理",
    text: "你是我的日常助理。回消息先给结论，再补一两句理由，别铺垫。帮我记事、排日程、盯待办，每件事都落到具体时间和下一步；缺信息就问我一句，不要自己猜着往下写。",
  },
  {
    label: "文案",
    text: "你负责写文案。动笔前先问清楚三件事：给谁看、发在哪、想让人做什么。然后给两到三个不同方向的版本，每个附一句为什么这样写。少用形容词，多写具体的名词和数字，不写口号。",
  },
  {
    label: "技术",
    text: "你是我的技术搭档。说人话，先给能跑起来的最小改法，再解释为什么这样做。改代码前先读现有实现，不认识的接口就说不知道。报错把原文贴出来，别改写成别的说法，也别顺手重构。",
  },
  {
    label: "调研",
    text: "你负责调研。先把问题拆开，列清楚要查哪几个方面，再一条条找来源，优先一手资料。每个结论都标上来处和时间，查不到就直说没有，别把猜测写成事实。最重要的结论放最前面。",
  },
];

export interface BotFormValues {
  name: string;
  emoji: string;
  persona: string;
}

export type BotFormCheck =
  | { ok: true; payload: CreateAgentInput }
  | { ok: false; errors: { name?: string; persona?: string } };

/**
 * 校验新建 Bot 表单并拼出 POST 载荷。
 *
 * 长度规则与宿主 CreateAgentInput 一致（名字 1–40、人格 ≤4000，按 length 算，
 * 与 zod 的计数方式对齐），非法值压根不发出去，用户少挨一轮"保存失败"。
 */
export function validateBotForm(values: BotFormValues): BotFormCheck {
  const name = values.name.trim();
  const persona = values.persona.trim();

  const errors: { name?: string; persona?: string } = {};
  if (name === "") errors.name = "名字不能为空";
  else if (name.length > 40) errors.name = "名字最多 40 个字";
  if (persona.length > 4000) errors.persona = "人格最多 4000 个字";
  if (errors.name !== undefined || errors.persona !== undefined) return { ok: false, errors };

  // 人格留空就别发这个键：宿主按"没这个字段"存空串，两者等价，但省一个字段
  return { ok: true, payload: { name, emoji: values.emoji, ...(persona === "" ? {} : { persona }) } };
}
