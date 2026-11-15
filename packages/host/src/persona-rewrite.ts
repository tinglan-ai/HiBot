import type { ChatMessage, LlmProvider } from "@hibot/llm";

/**
 * 人格上限与 Agent.persona 一致：模型改出更长的东西，连"保存"都过不了，
 * 与其让用户在弹层里再撞一次校验，不如在这里直接判成失败。
 */
export const PERSONA_MAX_CHARS = 4000;

export interface RewritePersonaOptions {
  provider: LlmProvider;
  model: string;
  /** 当前人格。空字符串表示新建、还没有人格 */
  persona: string;
  /** 用户那句"更简洁一点" */
  instruction: string;
  signal?: AbortSignal;
}

/**
 * 改写用的系统提示。
 *
 * 三件事必须说死，否则模型的默认习惯会毁掉草稿：
 * 解释和开场白会被人格原样存进去；代码围栏会让整篇人格变成一坨等宽字；
 * 擅自重排段落则会让用户认不出这是自己那份人格。
 */
const SYSTEM_PROMPT = [
  "你是人格编辑助手。用户会给你一份 Bot 的人格 Markdown，以及一句修改要求。",
  "只输出改写后的完整人格 Markdown：不解释、不加代码围栏、不要开场白。",
  "保留原有的段落结构与标题；没被要求改的部分尽量保持原样。",
].join("\n");

/** 模型偶尔仍会包一层围栏；只剥"整段被围栏包住"的情况，人格内部的代码块不动。 */
function stripCodeFence(text: string): string {
  const match = /^```(?:markdown|md)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/i.exec(text);
  return match === null ? text : (match[1] ?? "").trim();
}

/**
 * 让模型把人格改写一遍，返回草稿文本。
 *
 * 非流式聚合：说话式要的是"改完给我看"，中间过程对用户没有意义，
 * 逐字渲染反而让"看看改了什么"在飞行中闪个不停。
 */
export async function rewritePersona(options: RewritePersonaOptions): Promise<string> {
  const current = options.persona.trim();
  const messages: ChatMessage[] = [
    { role: "system", content: SYSTEM_PROMPT },
    {
      role: "user",
      content: [
        current === "" ? "当前人格为空，请按下面的要求写一份完整的人格 Markdown。" : "当前人格 Markdown：",
        ...(current === "" ? [] : ["", current]),
        "",
        "---",
        `修改要求：${options.instruction}`,
      ].join("\n"),
    },
  ];

  let text = "";
  for await (const event of options.provider.chat({
    model: options.model,
    messages,
    // 改写要贴着原稿：温度高了模型会顺手"发挥"几句用户没要的话
    temperature: 0.3,
    // 人格上限 4000 字，约 2000 token 足够写完，也拦得住模型长篇解释的跑偏
    maxTokens: 2000,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })) {
    switch (event.type) {
      case "text_delta":
        text += event.text;
        break;
      case "error":
        // provider 已经把原因说成人话了（超时、限流、HTTP 状态），原样往上抛
        throw new Error(event.message.trim() === "" ? "模型改写失败，稍后重试。" : event.message);
      default:
        break;
    }
  }

  const result = stripCodeFence(text.trim()).trim();
  if (result === "") {
    throw new Error("模型没有改出内容，换个说法再试。");
  }
  if (result.length > PERSONA_MAX_CHARS) {
    throw new Error(`改写后的人格有 ${result.length} 字，超过了 ${PERSONA_MAX_CHARS} 字上限，换个说法再试。`);
  }
  return result;
}
