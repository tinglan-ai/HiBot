import type { ChatMessage, LlmProvider, ToolSpec } from "@hibot/llm";
import type { ModelCapabilities } from "@hibot/protocol";

/**
 * 模型能力探测与降级。
 *
 * 背景：用户配的是"一个网关 + 一个模型名"，但有些模型/网关压根不接受 `tools`，
 * 当前行为是把 tools 一起发过去，网关回 400 "tools is not supported"，
 * 用户看到的是一条看不懂的英文错误，而界面上没有任何地方告诉他"换个模型"。
 *
 * 这里只放纯逻辑（怎么问、怎么判、怎么降级），网络与缓存留在 model-catalog：
 * 分类规则是这条支线最容易判错的地方，必须能脱离网络一行一个用例地测。
 */

/**
 * 探测用的那一个工具。
 *
 * 挑最平凡的形状（一个字符串参数）：探测只关心"网关收不收 tools 这个字段"，
 * 工具本身有没有用无关紧要；越简单的 schema 越不会被网关自己的校验拒掉，
 * 从而把一次"参数不认识"误判成"不支持工具"。
 */
export const PROBE_TOOL: ToolSpec = {
  type: "function",
  function: {
    name: "hibot_probe",
    description: "回声：把 text 原样返回。仅用于探测网关是否支持工具调用。",
    parameters: {
      type: "object",
      properties: { text: { type: "string", description: "任意字符串" } },
      required: ["text"],
    },
  },
};

/**
 * 探测请求体：一次真实但极小的对话请求（约 1 token）。
 *
 * max_tokens=1 是"花钱"这件事的硬上限：判定只看 HTTP 状态码与错误文本，
 * 不需要模型真的说出一句话。stream=false 则让网关用一个普通的 JSON 响应
 * 回完——流式下很多网关会先回 200 头再在流里报错，那种错判不出来。
 */
export function probeRequestBody(model: string): Record<string, unknown> {
  return {
    model,
    messages: [{ role: "user", content: "ping" }],
    max_tokens: 1,
    stream: false,
    tools: [PROBE_TOOL],
  };
}

/** 探测缓存键：加 `probe:` 前缀挂在模型清单同一份缓存文件里，互不覆盖 */
export function capabilityCacheKey(providerId: string, baseURL: string, keySuffix: string, model: string): string {
  // 带 model：同一把 Key 换一个模型，能力结论可能完全不同
  return `probe:${providerId}|${baseURL}|${keySuffix}|${model}`;
}

export interface ProbeResponse {
  /** HTTP 状态码；0 = 根本没拿到响应（超时、连不上） */
  status: number;
  /** 响应体原文（调用方已截断、已擦掉密钥） */
  bodyText: string;
}

/**
 * 上游错误文本里出现"模型本身不存在"时，即便夹着 unsupported 也不能判成"不支持工具"：
 * 用户真正要修的是模型名，我们判"不支持工具"等于指错方向。
 */
const MODEL_MISSING = /model.?(not found|not exist|does not exist)|no such model|invalid model|模型不存在|未知的模型/i;

/**
 * "网关明确拒绝了 tools"。
 *
 * 必须两件事同时成立（提到工具 + 提到拒绝），单看一个词都会误判：
 * - 只有 "unsupported"：可能是 "unsupported parameter: temperature"，与工具无关；
 * - 只有 "tools"：可能是 "tools must be an array"，那是我们请求格式的问题。
 */
const REJECTION = /unsupport|not support|not permitted|不是.*支持|不支持|unrecognized|unknown (parameter|argument|field)/i;
const MENTIONS_TOOL = /\b(tools?|functions?|tool_choice)\b|工具/i;

/** 上游文本给人看之前先压平：错误体常是整段 JSON，塞进徽章会撑成三行 */
function summarize(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 120);
}

/**
 * 一次探测响应 → 能力结论。
 *
 * 判定顺序就是"别把人骗了"的顺序：
 * 1. 2xx —— 网关收下了带 tools 的请求，说明它能调工具（哪怕模型选择不用；
 *    这里问的是"这条网关+模型这条链路支不支持"，不是"它这次调没调"）；
 * 2. 400/422 + 明确说工具不被支持 —— 这才是"不支持"；
 * 3. 其余一切（限流、鉴权、5xx、超时、模型名写错、空响应）—— unknown。
 *    宁可带着 tools 再赌一次，也不能让一个其实支持工具的模型失去能力。
 */
export function classifyProbe(response: ProbeResponse, now: number): ModelCapabilities {
  const { status } = response;
  const text = summarize(response.bodyText);

  if (status >= 200 && status < 300) {
    return { tools: true, reason: "网关接受了带工具的请求", probedAt: now };
  }

  if (status === 400 || status === 422) {
    if (MODEL_MISSING.test(response.bodyText)) {
      return { tools: "unknown", reason: `网关说这个模型名有问题（HTTP ${status}）：${text}`, probedAt: now };
    }
    if (MENTIONS_TOOL.test(response.bodyText) && REJECTION.test(response.bodyText)) {
      return { tools: false, reason: `网关不接受 tools 参数（HTTP ${status}）：${text}`, probedAt: now };
    }
    return {
      tools: "unknown",
      reason: `网关拒绝了这次请求，但没说清是不是不支持工具（HTTP ${status}）：${text}`,
      probedAt: now,
    };
  }

  if (status === 401 || status === 403) {
    return { tools: "unknown", reason: `密钥被拒（HTTP ${status}），先修好鉴权再检测`, probedAt: now };
  }
  if (status === 429) {
    return { tools: "unknown", reason: "被限流了（HTTP 429），过一会儿再检测", probedAt: now };
  }
  if (status === 0) {
    return { tools: "unknown", reason: text === "" ? "没有拿到网关的响应" : text, probedAt: now };
  }
  return { tools: "unknown", reason: `网关自己出错了（HTTP ${status}），与工具能力无关`, probedAt: now };
}

/**
 * 不支持工具时补进系统提示的那一句。
 *
 * 为什么还要说：`tools` 被摘掉之后，模型仍然会凭"AI 助手"的惯性去描述
 * "我来帮你建个文件"，让用户以为它动手了。先把规则说清楚，它就会老实回答。
 */
export const NO_TOOLS_NOTE =
  "（这个模型不支持工具调用，你只能直接回答：不要假装调用工具，也不要描述「我接下来要执行」的命令。）";

/**
 * 给不支持工具的模型套一层：摘掉 tools，并在系统提示里补一句。
 *
 * 为什么套在这一层（provider 适配器外面）而不是在回合里：回合那边每轮都要
 * 重算工具子集（request_tools 解锁），在那里再插一个能力分支，工具循环、
 * 续跑、群聊并行三条路都要各判一次。包在 provider 外面只有一处：无论谁发请求、
 * 发第几轮，出去的都是同一个形状。
 */
export function gateToolsByCapability(inner: LlmProvider, capabilities: ModelCapabilities): LlmProvider {
  if (capabilities.tools !== false) return inner;
  return {
    id: inner.id,
    async *chat(request) {
      // 用解构把 tools 摘掉而不是传 undefined：ChatRequest 开了 exactOptionalPropertyTypes
      const { tools: _dropped, ...rest } = request;
      yield* inner.chat({ ...rest, messages: withNoToolsNote(request.messages) });
    },
  };
}

/** 系统提示在最前面（turn.ts 拼上下文时就是这么排的），没有就补一条 */
function withNoToolsNote(messages: ChatMessage[]): ChatMessage[] {
  const [first, ...rest] = messages;
  if (first !== undefined && first.role === "system") {
    return [{ ...first, content: `${first.content}\n\n${NO_TOOLS_NOTE}` }, ...rest];
  }
  return [{ role: "system", content: NO_TOOLS_NOTE }, ...messages];
}
