import type { DomainEvent } from "@hibot/protocol";
import type { ApprovalView, MessageView } from "../lib/client.js";
import type { OutboxItem } from "../lib/outbox.js";

/**
 * 会话状态 + 事件折叠。
 *
 * 铁律（ADR-0005）：
 * - 流式 token 只进这里，**不进 TanStack Query 缓存**
 * - reducer 必须是纯函数，便于用录制的 fixture 回放测试
 * - 同一 partId 的 delta 会重复到达（重连重放），必须幂等
 */

export type { ApprovalView };

/**
 * 会话说到底要的那张审批卡：审批本体 + 发起人。
 *
 * 宿主一直在 DTO 里带 agentName（listApprovals 拉下来的对象天然有它），只有
 * approval.requested 这条事件以前不带——于是"刚弹出来的卡"没有署名，得重开会话
 * 才看得见。这一轮事件补齐了，这里把它一并映射进视图。
 *
 * 用交叉类型而不是去改 lib/client.ts 的 ApprovalView：那是整个客户端对宿主的
 * 接口契约，为了界面上一行字改全局类型，代价和收益不对等。字段可选是因为
 * 视图还有别的来源（升级前录制的事件、别处手拼的 fixture），缺了就不显示。
 */
export type ChatApprovalView = ApprovalView & { agentName?: string | null | undefined };

export interface ChatState {
  messages: MessageView[];
  /** 正在流式输出的消息 id */
  streamingId: string | null;
  /** 等着用户点按钮的审批（可能多条：一轮里模型连调几个工具） */
  approvals: ChatApprovalView[];
  /**
   * 正在组织回复的 Bot。
   *
   * 按 agentId 去重：同一只 Bot 的 true 帧可能因重连重放再来一次，
   * 叠加成两个指示器会让用户以为有两个人在打字。
   */
  typingAgentIds: string[];
  error: string | null;
  /**
   * 已处理事件的 seq 水位。seq 全局单调，重连重放时同一帧会再次到达；
   * 有了水位就能在入口整条丢弃，不必让每个分支各自去重（漏一个就翻倍）。
   */
  lastSeq: number;
}

export const initialChatState: ChatState = {
  messages: [],
  streamingId: null,
  approvals: [],
  typingAgentIds: [],
  error: null,
  lastSeq: 0,
};

export type ChatAction =
  /**
   * 换会话 / 重拉历史。
   *
   * seqReset 只在宿主重启（实例 id 变了、seq 从 1 重新计数）时为 true：
   * 那时旧水位比新事件都大，不归零的话闸门会把新事件全当重放丢掉。
   */
  | { type: "reset"; messages: MessageView[]; approvals?: ApprovalView[]; seqReset?: boolean }
  /**
   * 把更早的一页插到最前面（用户点「加载更早」）。
   *
   * 不碰 lastSeq：历史分页与事件流是两条独立的进度，翻旧消息不该推进事件水位，
   * 否则重连时宿主会以为客户端已经看到更新的位置，重放事件被整段丢掉。
   */
  | { type: "prepend"; messages: MessageView[] }
  | { type: "event"; event: DomainEvent }
  | { type: "approval_decided"; approvalId: string }
  /**
   * 用宿主最新的一份待审批覆盖本地列表。
   *
   * 审批决定失败时不能只把"正在消失"的卡留在界面外：宿主那边还是 pending，
   * 用户必须能再点一次。重拉后整份替换比逐条猜哪一张该回来可靠。
   */
  | { type: "approvals"; approvals: ApprovalView[] }
  /**
   * 切回一个还在流式的会话时恢复光标。
   *
   * 历史接口只返回已落库的消息，不返回"这条还在写"；切走再切回时只能由界面凭事件记录补这一笔。
   */
  | { type: "streaming"; messageId: string }
  | { type: "part_updated"; partId: string; content: string }
  | { type: "error"; message: string }
  /** 连接恢复时清掉"连接已断开"这类已过时的报错；不碰消息与水位 */
  | { type: "clear_error" }
  /**
   * 只清掉"正好是这一条"的报错。
   *
   * 用于重连成功：重连只能证明连接好了，不能证明刚才那次失败没发生过。
   * 无条件清会把"库写不进去"这类与连接无关的错误一起擦掉——用户看着输入框里的字
   * 被退回来，却没有任何说明。
   */
  | { type: "clear_error_if"; message: string };

/**
 * 历史消息进 store 前的归一化。
 *
 * 委派字段是后加的：升级前写下的历史、或者旧宿主的响应里根本没有这个 key。
 * 界面上只该有两种状态（有委派 / null），undefined 混进来会让"不是委派"的判断
 * 变成三态、每个读消息的地方都要防一次。这里补齐一次，后面就都干净了。
 */
function withDelegation(message: MessageView): MessageView {
  return message.delegation === undefined ? { ...message, delegation: null } : message;
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case "reset":
      return {
        messages: action.messages.map(withDelegation),
        streamingId: null,
        approvals: action.approvals ?? [],
        // 切会话/重拉历史后，上一个会话的"正在输入"不能跟过来
        typingAgentIds: [],
        error: null,
        // lastSeq 默认不清：seq 是宿主的全局进度，不随"切会话重拉历史"回退。
        // 归零后宿主重连重放的旧 delta 会被当成新事件再叠一遍，正文直接翻倍。
        // 只有宿主重启（seq 从头计数）才由调用方显式 seqReset。
        lastSeq: action.seqReset === true ? 0 : state.lastSeq,
      };

    case "prepend": {
      // 按 id 去重：重试上一次失败的分页时，同一批消息可能已经插过了
      const existing = new Set(state.messages.map((m) => m.id));
      const older = action.messages.filter((m) => !existing.has(m.id)).map(withDelegation);
      if (older.length === 0) return state;
      return { ...state, messages: [...older, ...state.messages] };
    }

    case "streaming":
      return { ...state, streamingId: action.messageId };

    case "error":
      // 失败就是本轮结束了：光标不能再亮着（断流时尤其明显——没有终态事件，只剩它提醒用户）。
      // 宿主恢复流式时会靠下一条 delta 把 streamingId 重新点起来。
      return { ...state, error: action.message, streamingId: null, typingAgentIds: [] };

    case "clear_error":
      return state.error === null ? state : { ...state, error: null };

    case "clear_error_if":
      return state.error !== action.message ? state : { ...state, error: null };

    case "approval_decided":
      return { ...state, approvals: state.approvals.filter((a) => a.id !== action.approvalId) };

    case "approvals":
      return { ...state, approvals: action.approvals };

    case "part_updated":
      return {
        ...state,
        messages: state.messages.map((m) =>
          m.parts.some((p) => p.id === action.partId)
            ? { ...m, parts: m.parts.map((p) => (p.id === action.partId ? { ...p, content: action.content } : p)) }
            : m,
        ),
      };

    case "event": {
      const e = action.event;

      // seq 闸门：<= 水位的就是重放或乱序旧帧，整条丢掉。放在分支最前面，
      // 后面的分支才能放心假设"每条事件都是新的"。
      if (e.seq <= state.lastSeq) return state;

      if (e.type === "agent.typing") {
        const already = state.typingAgentIds.includes(e.agentId);
        return {
          ...state,
          lastSeq: e.seq,
          // 重复的 true 不重复插入；重复的 false 只是再过滤一次，天然幂等
          typingAgentIds: e.active
            ? already
              ? state.typingAgentIds
              : [...state.typingAgentIds, e.agentId]
            : state.typingAgentIds.filter((id) => id !== e.agentId),
        };
      }

      if (e.type === "message.created") {
        // 已存在则不重复插入（重连重放同一个 seq 时）
        if (state.messages.some((m) => m.id === e.message.id)) return state;
        return {
          ...state,
          lastSeq: e.seq,
          // 新回合开始了，上一条红字该退场：一次失败之后成功聊上，报错还挂着就是假消息
          error: null,
          messages: [
            ...state.messages,
            {
              id: e.message.id,
              sessionId: e.message.sessionId,
              role: e.message.role,
              authorAgentId: e.message.authorAgentId,
              // 旧宿主的事件里没有这个字段：统一存 null，界面不用再分辨 undefined
              delegation: e.message.delegation ?? null,
              createdAt: e.message.createdAt,
              parts: e.message.parts.map((p) => ({ id: p.id, kind: p.kind, content: p.content })),
            },
          ],
        };
      }

      if (e.type === "message.part.delta") {
        const target = state.messages.find((m) => m.id === e.messageId);
        // 找不到目标消息（切会话瞬间别的会话的 delta、或 created 还没到）：
        // 不应用，也**不推进水位**。推进了就等于把这几个字永久跳过，
        // 后面重拉历史也补不回"用哪个 part 承接"的信息。
        if (!target) return state;
        return {
          ...state,
          lastSeq: e.seq,
          // 只有助手消息才进入"流式中"状态（用户消息不会收到 delta）
          streamingId: target?.role === "assistant" ? e.messageId : state.streamingId,
          messages: state.messages.map((m) => {
            if (m.id !== e.messageId) return m;
            const existing = m.parts.find((p) => p.id === e.partId);
            if (existing) {
              return {
                ...m,
                parts: m.parts.map((p) => (p.id === e.partId ? { ...p, content: p.content + e.delta } : p)),
              };
            }
            return { ...m, parts: [...m.parts, { id: e.partId, kind: e.kind, content: e.delta }] };
          }),
        };
      }

      if (e.type === "message.part.updated") {
        const found = state.messages.some((m) => m.id === e.messageId && m.parts.some((p) => p.id === e.partId));
        if (!found) return state;
        return {
          ...state,
          lastSeq: e.seq,
          messages: state.messages.map((m) =>
            m.id === e.messageId
              ? {
                  ...m,
                  parts: m.parts.map((p) => (p.id === e.partId ? { ...p, kind: e.kind, content: e.content } : p)),
                }
              : m,
          ),
        };
      }

      // 工具卡：开始时插入一个"运行中"的片段，结束时把内容覆盖成终态
      if (e.type === "tool.call.started") {
        const payload = JSON.stringify({
          toolName: e.toolName,
          argsPreview: e.argsPreview,
          status: "running",
          // 老宿主没有这个字段：undefined 会被 JSON.stringify 省掉，卡片上就不出撤销按钮
          runId: e.runId,
        });
        return {
          ...state,
          lastSeq: e.seq,
          streamingId: e.messageId,
          messages: state.messages.map((m) => {
            if (m.id !== e.messageId) return m;
            /**
             * 同一个片段重复开始就更新，不再加一张卡。
             *
             * 两种真实路径都会走到这里：断点续跑会复用挂起前那张卡（同一个 partId），
             * 断线重连后会重放一段已收到的事件。追加的话用户会看到两张一模一样的"运行中"，
             * 其中一张永远不结束。
             */
            if (m.parts.some((p) => p.id === e.partId)) {
              return { ...m, parts: m.parts.map((p) => (p.id === e.partId ? { ...p, content: payload } : p)) };
            }
            return { ...m, parts: [...m.parts, { id: e.partId, kind: "tool_call", content: payload }] };
          }),
        };
      }

      if (e.type === "tool.call.finished") {
        const payload = JSON.stringify({
          toolName: e.toolName,
          argsPreview: findToolArgsPreview(state, e.partId),
          status: e.status,
          summary: e.summary,
          runId: e.runId,
          // 只有宿主说"这一轮有可撤销的改动"时界面才给按钮
          revertable: e.revertable === true,
        });
        return {
          ...state,
          lastSeq: e.seq,
          messages: state.messages.map((m) =>
            m.id === e.messageId
              ? { ...m, parts: m.parts.map((p) => (p.id === e.partId ? { ...p, content: payload } : p)) }
              : m,
          ),
        };
      }

      if (e.type === "approval.requested") {
        if (state.approvals.some((a) => a.id === e.approvalId)) return state;
        return {
          ...state,
          lastSeq: e.seq,
          approvals: [
            ...state.approvals,
            {
              id: e.approvalId,
              /**
               * 群聊里这张卡是谁要的。schema 已经要求必填，但事件流入口之外还有
               * 别的供货方（升级前录制的 fixture、手写的回放数据），缺字段时退回
               * null —— 卡片会整行不显示，不编一个"未知 Bot"占地方。
               */
              agentName: e.agentName ?? null,
              toolName: e.toolName,
              description: e.description,
              reason: e.reason,
              argsPreview: e.argsPreview,
              targetPath: e.targetPath,
              impact: e.impact,
              highRisk: e.highRisk,
              grantScope: e.grantScope,
              expiresAt: e.expiresAt,
              // 后台回合的卡要能说「今晚不处理它会失效」；旧宿主不带这个字段，按交互回合算
              background: e.background === true,
            },
          ],
        };
      }

      if (e.type === "approval.resolved") {
        return { ...state, lastSeq: e.seq, approvals: state.approvals.filter((a) => a.id !== e.approvalId) };
      }

      if (e.type === "message.part.completed") {
        /**
         * 片段定稿：宿主可能改过它的类型。
         *
         * 工具轮里的旁白就是这样：流式时只能按 text 发出去（那会儿还不知道模型要调工具），
         * 宿主在 tool_call_start 到达时把它归成 reasoning，再用这一帧把结论带过来。
         * 认不出的 partId 什么都不改（切会话瞬间的迟到帧）。
         */
        return {
          ...state,
          lastSeq: e.seq,
          messages: state.messages.map((m) =>
            m.id === e.messageId
              ? { ...m, parts: m.parts.map((p) => (p.id === e.partId ? { ...p, kind: e.kind } : p)) }
              : m,
          ),
        };
      }

      if (e.type === "message.completed") {
        // 兜底清掉这条消息作者的"正在输入"：false 帧若因断线丢了，指示器会永久挂着
        const authorAgentId = state.messages.find((m) => m.id === e.messageId)?.authorAgentId ?? null;
        /**
         * 被最大长度截断的标记：只落在这条消息上，让它在正文下面说一句"没写完"。
         * 旧宿主不带这个字段（可选），undefined 与 false 一样按"正常结束"处理。
         */
        const messages =
          e.truncated === true
            ? state.messages.map((m) => (m.id === e.messageId ? { ...m, truncated: true } : m))
            : state.messages;
        return {
          ...state,
          messages,
          lastSeq: e.seq,
          error: null,
          typingAgentIds:
            authorAgentId === null
              ? state.typingAgentIds
              : state.typingAgentIds.filter((id) => id !== authorAgentId),
          streamingId: state.streamingId === e.messageId ? null : state.streamingId,
        };
      }

      if (e.type === "error") {
        return { ...state, lastSeq: e.seq, error: e.message, streamingId: null };
      }

      return state;
    }

    default:
      return state;
  }
}

/** 从已有片段里取出参数预览（finished 事件不带它，免得重复传大字符串） */
function findToolArgsPreview(state: ChatState, partId: string): string {
  for (const m of state.messages) {
    const p = m.parts.find((x) => x.id === partId);
    if (!p) continue;
    try {
      const parsed = JSON.parse(p.content) as { argsPreview?: string };
      return parsed.argsPreview ?? "";
    } catch {
      return "";
    }
  }
  return "";
}

/** 一条消息里可展示的文本（把 text 片段拼起来，忽略 reasoning 与工具卡） */
export function messageText(message: MessageView): string {
  return message.parts
    .filter((p) => p.kind === "text")
    .map((p) => p.content)
    .join("");
}

/** 是否有可展示的推理过程 */
export function messageReasoning(message: MessageView): string {
  return message.parts
    .filter((p) => p.kind === "reasoning")
    .map((p) => p.content)
    .join("");
}

/** 工具卡内容。历史消息里存的是 JSON，解析失败就当作纯文本（老数据宽容） */
export interface ToolCard {
  toolName: string;
  argsPreview: string;
  status: "running" | "ok" | "error" | "denied";
  summary?: string;
  /** 这一轮属于哪个 run（B0）。有它、且 revertable 为真时卡片上才出「撤销这一轮」 */
  runId?: string;
  /** 这一轮有没有可撤销的文件改动（宿主查表得出，界面不猜） */
  revertable?: boolean;
}

/**
 * 工具卡里给用户看的参数。
 *
 * 模型传的是 JSON，直接摊在界面上是 `{"command":"rmdir /s /q build"}`——用户要读的是
 * 中间那截命令。命令/路径这类最常见的参数直接摊开，其余按键值对显示；
 * 解析失败（预览被截断过）就原样返回，不猜。
 */
export function humanArgs(argsPreview: string): string {
  const text = argsPreview.trim();
  if (!text.startsWith("{")) return argsPreview;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return argsPreview;
  }
  for (const key of ["command", "path", "cwd"]) {
    const value = parsed[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  const pairs = Object.entries(parsed).map(
    ([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`,
  );
  // 空对象返回空串：卡片标题会因此只留动词（「看窗口」），而不是「看窗口 · {}」
  return pairs.length > 0 ? pairs.join("  ") : "";
}

export function parseToolCard(content: string): ToolCard | null {
  try {
    const parsed = JSON.parse(content) as Partial<ToolCard>;
    if (typeof parsed.toolName !== "string") return null;
    return {
      toolName: parsed.toolName,
      argsPreview: parsed.argsPreview ?? "",
      status: parsed.status ?? "ok",
      ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
      // 历史卡片也要能撤销：这两行就是"重开会话之后按钮还在"的唯一来源
      ...(typeof parsed.runId === "string" ? { runId: parsed.runId } : {}),
      ...(parsed.revertable === true ? { revertable: true } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * 对话流里的图片附件（kind === "attachment" 的片段内容）。
 *
 * 片段 content 是一段 JSON：`{"kind":"image","url":"/v1/blobs/<sha256>","alt":"…","path":"…","width":1024,"height":1024}`。
 * alt / path / width / height 都是可选的，宿主给不出来时就不给——这里不编默认值，
 * 由渲染那层决定说什么（缺宽高就只是没有预留高度，图照样显示）。
 */
export interface ImageAttachment {
  /** 相对宿主的路径，形如 /v1/blobs/<64 位 sha256> */
  url: string;
  /** 提示词前 60 字，用作 alt；没有就是 null */
  alt: string | null;
  /** 工作区里的绝对路径（「复制路径」用）；没有就是 null */
  path: string | null;
  /**
   * 像素宽高（宿主从 PNG 头里读的）。
   *
   * 给 <img> 的 width/height 用：浏览器拿到这两个数就能在解码前把那一行留好，
   * 虚拟滚动不会先按"图还没来"排一遍再跳。读不出来就是 null（旧数据也没有）。
   */
  width: number | null;
  height: number | null;
}

/** 像素数：正整数才算数，其余（小数、字符串、0、负数）一律 null——假的框比没有更糟 */
function pixelCount(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * 只有宿主自己的 blob 路径才算图片。
 *
 * 前缀必须钉死：片段来自模型输出，若它给一个 http(s):// 或 file:// 的地址，
 * 拼上 origin 之后界面就会去拉一个我们没打算拉的东西（外链图片、本地文件）。
 */
const BLOB_PATH_PREFIX = "/v1/blobs/";

/**
 * 解析附件片段。返回 null = "这不是一张我们能显示的图"，调用方据此退化成纯文本。
 *
 * 坏 JSON、别的 kind、别的前缀、缺 url……一律返回 null 而不是抛：一条坏片段
 * 只能让它自己退化，不能让整条消息从界面上消失（那是数据损坏看起来像丢消息）。
 */
export function parseImageAttachment(content: string): ImageAttachment | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  // as: JSON.parse 的结果本来就没有形状，下面每个字段逐个按 typeof 收窄
  const record = parsed as Record<string, unknown>;
  if (record.kind !== "image") return null;
  const url = record.url;
  // 长度要大于前缀：光一个目录路径换来的是一张必然 404 的 broken image
  if (typeof url !== "string" || !url.startsWith(BLOB_PATH_PREFIX) || url.length === BLOB_PATH_PREFIX.length) {
    return null;
  }
  const alt = typeof record.alt === "string" && record.alt.trim() !== "" ? record.alt : null;
  const path = typeof record.path === "string" && record.path.trim() !== "" ? record.path : null;
  // 宽高要么两个都是正整数，要么都不带：只对一个，撑出来的框一定是错的
  const width = pixelCount(record.width);
  const height = pixelCount(record.height);
  const sized = width !== null && height !== null;
  return { url, alt, path, width: sized ? width : null, height: sized ? height : null };
}

/** 一条还没送出去的消息在界面上的样子（§4.4） */
export type PendingStatus = "queued" | "sending" | "failed";

/** 徽标上的字：状态得自己说得清，颜色只是第二层 */
export const PENDING_STATUS_LABEL: Record<PendingStatus, string> = {
  queued: "待发送",
  sending: "正在发送…",
  failed: "发送失败",
};

export interface PendingMessage {
  /** 幂等键当行 id：与库里消息的 id 不会撞 */
  id: string;
  text: string;
  /** 入队时刻；拿不到就是 null，不编一个"刚才" */
  createdAt: number | null;
  status: PendingStatus;
}

export interface PendingOptions {
  /** 只看当前会话：在 A 里排的话不该出现在 B 的消息流里 */
  sessionId: string | null;
  /** 入队时刻表，键是幂等键 */
  enqueuedAt: ReadonlyMap<string, number>;
  /** 正在发的那条（队列逐条发，永远只有队首在飞） */
  sendingId?: string | null;
  failedId?: string | null;
}

/**
 * 待发队列 → 消息流末尾那几条，保持入队顺序。
 *
 * 不进 ChatState.messages：那里每条都对应库里真有的行，分页游标、虚拟滚动行高与
 * 「加载更早」的锚点全按它算，混进还没落库的话会让这三处都算错。
 */
export function pendingMessages(
  items: readonly OutboxItem[],
  options: PendingOptions,
): PendingMessage[] {
  const { sessionId, enqueuedAt, sendingId = null, failedId = null } = options;
  if (sessionId === null) return [];
  return items
    .filter((item) => item.sessionId === sessionId)
    .map(
      (item): PendingMessage => ({
        id: item.clientMessageId,
        text: item.text,
        createdAt: enqueuedAt.get(item.clientMessageId) ?? null,
        // 失败优先：已经确定发不出去的，不该再显示"正在发送"
        status:
          item.clientMessageId === failedId
            ? "failed"
            : item.clientMessageId === sendingId
              ? "sending"
              : "queued",
      }),
    );
}
