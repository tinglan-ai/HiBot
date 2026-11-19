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

/**
 * 探测流式的请求体：与工具探测唯一的差别是把 stream 打开、且不夹工具。
 *
 * 不夹工具，是因为这个请求问的是"流这一项"：带上 tools 只会给网关多一个拒绝的理由，
 * 把"不支持流式"错判成"不支持工具"——两个结论混在一起，用户就不知道该换什么了。
 */
export function probeStreamRequestBody(model: string): Record<string, unknown> {
  return {
    model,
    messages: [{ role: "user", content: "ping" }],
    max_tokens: 1,
    stream: true,
  };
}

/** 探测缓存键：加 `probe:` 前缀挂在模型清单同一份缓存文件里，互不覆盖 */
export function capabilityCacheKey(providerId: string, baseURL: string, keySuffix: string, model: string): string {
  // 带 model：同一把 Key 换一个模型，能力结论可能完全不同
  return `probe:${providerId}|${baseURL}|${keySuffix}|${model}`;
}

/** 分类结果里装进 ModelCapabilities 的那一段。probedAt 由调用方统一盖，两枚徽标同一时刻 */
export type ToolsCapability = Pick<ModelCapabilities, "tools" | "reason" | "probedAt">;
export type StreamCapability = Pick<ModelCapabilities, "stream" | "streamReason">;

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
const MENTIONS_STREAM = /\bstream(ing)?\b|流式/i;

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
export function classifyProbe(response: ProbeResponse, now: number): ToolsCapability {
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

export interface StreamProbeResponse {
  /** HTTP 状态码；0 = 根本没拿到响应（超时、连不上） */
  status: number;
  /** 响应头里的 content-type 原样（有的网关只有这一处能看出是不是事件流） */
  contentType: string;
  /** 响应开头的一小段（2xx 时只读到第一块就断开，见 model-catalog） */
  bodyText: string;
}

/**
 * 一次流式探测 → "支不支持 stream"。
 *
 * 判定顺序与工具那条一致，但证据不同：流式有响应头可用，那是比响应体更硬的信号：
 * 1. 2xx + `text/event-stream` —— 支持。多数网关就这么回，header 一到就够定论了；
 * 2. 2xx + 首字节是 `data:` —— 也支持。有的网关漏设 content-type，但流骗不了人；
 * 3. 2xx + 整块 JSON —— **不支持**。这不是"探测失败"，而是很有用的事实：
 *    网关收下了 stream: true 却悄悄降级了，宿主再按流式发就只会拿到一整块 JSON 解析失败；
 * 4. 400/422 且明确提到 stream —— 不支持；
 * 5. 其余（鉴权、限流、5xx、超时、模型名错、看不懂的 2xx）—— unknown。
 *    unknown 一律照旧按流式发：没测出来就降级等于替用户做了个没有依据的决定。
 */
export function classifyStreamProbe(response: StreamProbeResponse): StreamCapability {
  const { status } = response;
  const text = summarize(response.bodyText);
  const contentType = response.contentType.toLowerCase();

  if (status >= 200 && status < 300) {
    if (contentType.includes("text/event-stream")) {
      return { stream: true, streamReason: "网关按事件流返回（text/event-stream）" };
    }
    if (/^\s*data:/m.test(response.bodyText)) {
      return { stream: true, streamReason: "网关按事件流返回（首字节是 data:）" };
    }
    const trimmed = response.bodyText.trim();
    if (trimmed !== "" && (contentType.includes("json") || trimmed.startsWith("{") || trimmed.startsWith("["))) {
      return { stream: false, streamReason: "网关收下了 stream 参数，回的是整块 JSON（悄悄降级了）" };
    }
    return {
      stream: "unknown",
      streamReason: `网关 2xx，但从响应里看不出是不是事件流${contentType === "" ? "" : `（content-type: ${contentType}）`}`,
    };
  }

  if (status === 400 || status === 422) {
    // 与工具那条同一个道理：模型名写错时该改的是模型名，判成"不支持流式"是指错方向
    if (MODEL_MISSING.test(response.bodyText)) {
      return { stream: "unknown", streamReason: `网关说这个模型名有问题（HTTP ${status}），与流式无关：${text}` };
    }
    if (MENTIONS_STREAM.test(response.bodyText) && REJECTION.test(response.bodyText)) {
      return { stream: false, streamReason: `网关不接受 stream 参数（HTTP ${status}）：${text}` };
    }
    return {
      stream: "unknown",
      streamReason: `网关拒绝了这次请求，但没说清是不是不支持流式（HTTP ${status}）：${text}`,
    };
  }

  if (status === 401 || status === 403) {
    return { stream: "unknown", streamReason: `密钥被拒（HTTP ${status}），先修好鉴权再检测` };
  }
  if (status === 429) return { stream: "unknown", streamReason: "被限流了（HTTP 429），过一会儿再检测" };
  if (status === 0) {
    return { stream: "unknown", streamReason: text === "" ? "没有拿到网关的响应" : text };
  }
  return { stream: "unknown", streamReason: `网关自己出错了（HTTP ${status}），与流式能力无关` };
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

/**
 * 已知不支持流式时，在 http 这一层把请求改写掉：`stream: true` → `false`，
 * 再把整块回包摊成一条事件流交回给适配器。
 *
 * 为什么不自己写一条"非流式 → 事件"的路径：消息的线上形状（assistant.tool_calls、
 * role=tool 的 tool_call_id）与 chunk 拆解在 @hibot/llm 里已经实现过一次，再抄一份
 * 迟早与它不一致；而且那样一来工具调用要在两条路径上各修一次。
 * 这里只做形状转换，适配器照旧按事件流解析——内核拿到的还是同一条
 * text_delta / tool_call_* 通道，渲染与工具循环一行都不用改（卡片说的"一次性大 delta"）。
 */
export function nonStreamFetch(inner: typeof fetch): typeof fetch {
  return async (input, init) => {
    const body = init?.body;
    // 不是我们发的那种 JSON 请求（例如将来有人 GET）：原样放过去，别自作聪明
    if (typeof body !== "string") return inner(input, init);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(body) as Record<string, unknown>;
    } catch {
      return inner(input, init);
    }

    const res = await inner(input, { ...init, body: JSON.stringify({ ...parsed, stream: false }) });
    // 非 2xx 原样交回去：适配器本来就按状态码报一条人话错误，这里不该插手
    if (!res.ok) return res;

    const text = await res.text();
    if (/^\s*data:/m.test(text)) {
      // 网关无视了 stream:false，还是回了事件流：原样交给适配器，它本来就是按流解析的
      return new Response(text, { status: res.status, headers: { "content-type": "text/event-stream" } });
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`非流式降级：网关返回的既不是事件流也不是 JSON（${summarize(text) || "空响应"}）`);
    }
    return new Response(toSse(payload), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
}

/**
 * 一整块 chat/completions 回包 → 一条事件流（OpenAI 兼容形状）。
 *
 * 只搬适配器认识的那几个字段：content / reasoning_content / tool_calls / finish_reason / usage。
 * 认不出的形状直接抛错——比"回一句空话"诚实：用户至少知道这一轮没发出去。
 */
function toSse(payload: unknown): string {
  const root = (typeof payload === "object" && payload !== null ? payload : {}) as {
    choices?: Array<{ message?: unknown; finish_reason?: unknown }>;
    usage?: unknown;
  };
  const choice = Array.isArray(root.choices) ? root.choices[0] : undefined;
  if (choice === undefined) throw new Error("非流式降级：网关的回包里没有 choices");

  const message = (
    typeof choice.message === "object" && choice.message !== null ? choice.message : {}
  ) as Record<string, unknown>;
  const frames: unknown[] = [];

  // DeepSeek/GLM/Qwen/Kimi 叫 reasoning_content，OpenAI 叫 reasoning：适配器两种都认
  const reasoning = str(message["reasoning_content"]) ?? str(message["reasoning"]);
  if (reasoning !== null && reasoning !== "") {
    frames.push({ choices: [{ delta: { reasoning_content: reasoning } }] });
  }
  const content = str(message["content"]);
  if (content !== null && content !== "") frames.push({ choices: [{ delta: { content } }] });

  const calls = Array.isArray(message["tool_calls"]) ? message["tool_calls"] : [];
  calls.forEach((call, index) => {
    const item = (typeof call === "object" && call !== null ? call : {}) as {
      id?: unknown;
      function?: { name?: unknown; arguments?: unknown };
    };
    frames.push({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index,
                id: str(item.id) ?? `call_${index}`,
                function: {
                  name: str(item.function?.name) ?? "",
                  arguments: str(item.function?.arguments) ?? "{}",
                },
              },
            ],
          },
        },
      ],
    });
  });

  frames.push({
    choices: [
      {
        delta: {},
        finish_reason: str(choice.finish_reason) ?? (calls.length > 0 ? "tool_calls" : "stop"),
      },
    ],
    ...(root.usage === undefined ? {} : { usage: root.usage }),
  });
  return `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`;
}

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
