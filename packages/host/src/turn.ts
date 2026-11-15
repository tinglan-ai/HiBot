import type { ChatMessage, LlmProvider, ToolCallPayload } from "@hibot/llm";
import {
  REQUEST_TOOLS_NAME,
  decide,
  fingerprint,
  getTool,
  listTools,
  parseToolRequest,
  selectToolsFor,
  tierRank,
  toOpenAiTools,
  type JobService,
  type PermissionTier,
  type ToolResult,
} from "@hibot/tools";
import type { MessageRow } from "@hibot/store";
import type { ApprovalsRepo, AuditRepo, GrantsRepo, MessagesRepo, SessionsRepo } from "./ports.js";
import type { EventBus } from "./events.js";
import type { Logger } from "./logger.js";

export interface RunTurnInput {
  sessionId: string;
  userText: string;
  clientMessageId: string;
  provider: LlmProvider;
  model: string;
  systemPrompt?: string;
  historyLimit?: number;
  /** 用户点"停止"时中断整轮（含正在跑的命令） */
  signal?: AbortSignal;
  /** 群聊里这条回复是谁说的；单聊可省略 */
  authorAgentId?: string | null;
  /** 群聊里自己的名字（历史消息署名要用）；单聊可省略 */
  authorName?: string;
}

/**
 * 一只 Bot 的回复回合（不含用户消息落库）。
 *
 * 群聊里用户只说一句话，但每个参与者都要各自接一轮。把"落用户消息"与
 * "跑回复"分开，是因为它们次数不一样——合在一起就只能给每个 Bot 重复写一遍用户消息。
 */
export interface AssistantTurnInput {
  sessionId: string;
  /** 这条回复的作者；null = 单聊里没记录作者的历史数据 */
  authorAgentId: string | null;
  /** 作者名字：群聊历史里要给别的消息署名 */
  authorName: string;
  /** 群聊参与者（含自己）；单聊不传。传了才给历史里的助手消息加「名字：」前缀 */
  groupParticipants?: ReadonlyArray<{ id: string; name: string }>;
  /** 用户这一轮说的原话：按需投喂工具时用它判断意图 */
  userText: string;
  provider: LlmProvider;
  model: string;
  systemPrompt?: string;
  historyLimit?: number;
  signal?: AbortSignal;
}

export interface RunTurnDeps {
  sessions: SessionsRepo;
  messages: MessagesRepo;
  approvals: ApprovalsRepo;
  grants: GrantsRepo;
  audit: AuditRepo;
  logger: Logger;
  jobs: JobService;
  bus: EventBus;
  /** 工具的工作区边界与权限档位 */
  workspaceRoot: string;
  tier: PermissionTier;
  /**
   * 等待用户对某条审批做决定。
   *
   * ponytail: 现在是"回合内 await"，因为没有任务状态机（HIB-025）。
   * 文档要求的 suspend/resume 版本等任务系统上线再换——届时这里会变成
   * 返回 { kind: "suspended" } 而不是等一个 Promise。
   */
  awaitApproval: (
    approvalId: string,
    signal: AbortSignal,
  ) => Promise<"once" | "always" | "deny" | "aborted">;
}

/**
 * 同一 clientMessageId 重复提交。
 *
 * 不是故障，是调用方在重试——但重跑一个有副作用的回合（写文件、删文件）比 409 危险。
 * 让上层把它翻译成 409，调用方知道"这句话已经发过了"。
 */
export class DuplicateMessageError extends Error {
  constructor(readonly userMessageId: string) {
    super("这条消息已经发送过了，不会重复执行。");
    this.name = "DuplicateMessageError";
  }
}

/** 一条回复里最多几轮工具调用。超过就停：多半是模型在打转。 */
const MAX_TOOL_ROUNDS = 8;

/** 审批超时。交互对话 1h、后台任务 12h（《10-架构/04》§4.4）。 */
const APPROVAL_TTL_MS = 60 * 60 * 1000;

/** 存在 tool_call 片段里的 JSON。UI 按它渲染工具卡。 */
interface ToolPart {
  toolName: string;
  argsPreview: string;
  status: "running" | "ok" | "error" | "denied";
  summary?: string;
}

/**
 * 执行一次对话回合。
 *
 * 顺序很重要（这是"崩溃后能恢复"的基础）：
 * 1. 先落库用户消息（幂等）→ 发 message.created
 * 2. 再落库助手消息骨架 → 发 message.created
 * 3. 流式过程中：每个 delta 同时写库 + 发事件（写库在前，保证 UI 看到的都能查到）
 * 4. 模型要调工具就执行（可能经过审批），把结果回灌后继续下一轮
 * 5. 结束时发 message.completed，带 usage
 */
/**
 * 用户消息落库 + 事件。群聊里只发生一次。
 *
 * 幂等：同一 clientMessageId 又来了一次就抛 DuplicateMessageError——
 * 重复执行写/删是真实副作用，静默重跑比报错危险得多。
 */
export function appendUserMessage(
  deps: Pick<RunTurnDeps, "messages" | "sessions" | "bus">,
  input: { sessionId: string; text: string; clientMessageId: string },
): MessageRow {
  const { message, created } = deps.messages.append({
    sessionId: input.sessionId,
    role: "user",
    clientMessageId: input.clientMessageId,
  });
  if (!created) {
    // 返回"首次结果"需要额外的关联查询，等真出现重试需求再做。
    throw new DuplicateMessageError(message.id);
  }

  const part = deps.messages.appendPart({
    messageId: message.id,
    kind: "text",
    content: input.text,
  });
  deps.bus.emit({
    type: "message.created",
    sessionId: input.sessionId,
    message: {
      id: message.id,
      sessionId: input.sessionId,
      role: "user",
      authorAgentId: null,
      createdAt: message.createdAt,
      parts: [{ id: part.id, kind: "text", content: part.content }],
    },
  });

  // 会话的 updated_at 必须跟着消息走：会话列表按它排序，Bot 列表的"最后活跃"也读它。
  // 漏掉这一行，聊过的会话永远排在后面，界面上看起来像"没动静"。
  deps.sessions.touch(input.sessionId);
  return message;
}

/**
 * 单聊的完整回合：落用户消息 + 一只 Bot 回复。
 * 群聊请分别调用 appendUserMessage 与 runAssistantTurn。
 */
export async function runTurn(
  deps: RunTurnDeps,
  input: RunTurnInput,
): Promise<{ assistantMessageId: string }> {
  appendUserMessage(deps, {
    sessionId: input.sessionId,
    text: input.userText,
    clientMessageId: input.clientMessageId,
  });
  return runAssistantTurn(deps, {
    sessionId: input.sessionId,
    authorAgentId: input.authorAgentId ?? null,
    authorName: input.authorName ?? "HiBot",
    userText: input.userText,
    provider: input.provider,
    model: input.model,
    ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
    ...(input.historyLimit !== undefined ? { historyLimit: input.historyLimit } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  });
}

/** 执行一次助手回复：落 assistant 消息骨架 → 流式写库/发事件 → 工具循环。 */
export async function runAssistantTurn(
  deps: RunTurnDeps,
  input: AssistantTurnInput,
): Promise<{ assistantMessageId: string }> {
  const { messages, bus } = deps;

  const assistant = messages.append({
    sessionId: input.sessionId,
    role: "assistant",
    authorAgentId: input.authorAgentId,
  }).message;
  bus.emit({
    type: "message.created",
    sessionId: input.sessionId,
    message: {
      id: assistant.id,
      sessionId: input.sessionId,
      role: "assistant",
      authorAgentId: input.authorAgentId,
      createdAt: assistant.createdAt,
      parts: [],
    },
  });

  const signal = input.signal ?? new AbortController().signal;

  // 组装上下文：系统提示 + 最近历史（含刚写入的用户消息）
  const history = messages.listBySession(input.sessionId, input.historyLimit ?? 30);

  /**
   * 这一轮投喂哪些工具（《10-架构/04》§2.15）。
   *
   * 每轮重算而不是开头算一次：request_tools 解锁后要立刻生效，
   * run_command 转后台后 read_process_output 也要跟着出现。
   */
  const recentTools = collectRecentTools(history);
  const requested = new Set<string>();
  const buildTools = (): ReturnType<typeof selectToolsFor> =>
    selectToolsFor({
      text: input.userText,
      tier: deps.tier,
      hasLiveJobs: deps.jobs.list().some((job) => job.status === "running"),
      recentTools,
      requested: [...requested],
    });

  // 没投喂的工具不能留给模型瞎猜：明确告诉它"缺了哪些、怎么要"
  const offered = new Set(buildTools().map((tool) => tool.name));
  const withheld = listTools()
    .map((tool) => tool.name)
    .filter((name) => !offered.has(name));
  const toolHint =
    withheld.length === 0
      ? ""
      : `\n\n这一轮没有直接提供这些工具：${withheld.join("、")}。需要用时先调用 ${REQUEST_TOOLS_NAME} 申请，下一轮就能用。`;
  const systemPrompt = `${input.systemPrompt ?? ""}${toolHint}`.trim();

  const chatMessages: ChatMessage[] = [
    ...(systemPrompt ? [{ role: "system" as const, content: systemPrompt }] : []),
    ...history.map((m) => ({
      role: m.role,
      content: historyContent(m, input),
    })),
  ].filter((m) => m.content.length > 0);

  // 累加器而不是可空对象：?/?? 在循环里的窄化会让 TS 退化成 never
  let inTokens = 0;
  let outTokens = 0;
  let cachedTokens: number | undefined;

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    let textPartId: string | null = null;
    let reasoningPartId: string | null = null;
    let roundText = "";
    const pending = new Map<number, { id: string; name: string; args: string }>();

    for await (const event of untilAborted(
      input.provider.chat({ model: input.model, messages: chatMessages, tools: toOpenAiTools(buildTools()), signal }),
      signal,
    )) {
      switch (event.type) {
        case "text_delta": {
          if (!textPartId) {
            textPartId = messages.appendPart({ messageId: assistant.id, kind: "text" }).id;
          }
          messages.appendToPart(textPartId, event.text);
          roundText += event.text;
          bus.emit({
            type: "message.part.delta",
            sessionId: input.sessionId,
            messageId: assistant.id,
            partId: textPartId,
            kind: "text",
            delta: event.text,
          });
          break;
        }
        case "reasoning_delta": {
          if (!reasoningPartId) {
            reasoningPartId = messages.appendPart({ messageId: assistant.id, kind: "reasoning" }).id;
          }
          messages.appendToPart(reasoningPartId, event.text);
          bus.emit({
            type: "message.part.delta",
            sessionId: input.sessionId,
            messageId: assistant.id,
            partId: reasoningPartId,
            kind: "reasoning",
            delta: event.text,
          });
          break;
        }
        case "tool_call_start": {
          pending.set(event.index, { id: event.id, name: event.name, args: "" });
          break;
        }
        case "tool_call_delta": {
          const slot = pending.get(event.index);
          if (slot) slot.args += event.argumentsDelta;
          break;
        }
        case "tool_call_end":
          break;
        case "usage":
          inTokens += event.inputTokens;
          outTokens += event.outputTokens;
          if (event.cachedTokens !== undefined) cachedTokens = event.cachedTokens;
          break;
        case "error":
          // 用户点了停止时 provider 也会以中止收场，那不是故障，别弹红字吓人
          if (signal.aborted) break;
          deps.logger.warn("模型返回错误", {
            sessionId: input.sessionId,
            code: event.code,
            retryable: event.retryable,
            detail: event.message,
          });
          bus.emit({
            type: "error",
            code: event.code,
            message: event.message,
            retryable: event.retryable,
          });
          break;
        case "done":
        default:
          break;
      }
    }

    if (pending.size === 0 || signal.aborted) break;

    const calls: ToolCallPayload[] = [...pending.entries()]
      .toSorted(([a], [b]) => a - b)
      .map(([, c]) => ({ id: c.id, name: c.name, arguments: c.args }));

    // 必须先回传 assistant 的 tool_calls，再给 tool 结果；否则第二轮上下文不完整
    chatMessages.push({ role: "assistant", content: roundText, toolCalls: calls });

    // 这一轮模型能看到的工具名。execute 时用它给"未知工具"写准确提示
    const availableNames = buildTools().map((tool) => tool.name);
    for (const call of calls) {
      if (signal.aborted) break;
      const result = await runOneTool(
        deps,
        input.sessionId,
        assistant.id,
        input.authorAgentId,
        call,
        signal,
        availableNames,
      );
      // request_tools 的"解锁"发生在下一轮的 buildTools()；这里把回执换成
      // 本次申请的真实结果（能用 / 越权 / 不存在），否则模型会反复申请
      const content =
        call.name === REQUEST_TOOLS_NAME
          ? unlockRequestedTools(call.arguments, deps.tier, requested)
          : result.content;
      chatMessages.push({ role: "tool", toolCallId: call.id, content });
    }
  }

  const usage =
    inTokens === 0 && outTokens === 0 && cachedTokens === undefined
      ? null
      : {
          inputTokens: inTokens,
          outputTokens: outTokens,
          ...(cachedTokens !== undefined ? { cachedTokens } : {}),
        };

  bus.emit({
    type: "message.completed",
    sessionId: input.sessionId,
    messageId: assistant.id,
    usage,
  });

  return { assistantMessageId: assistant.id };
}

/**
 * 执行一次工具调用：判定 → 审批 → 执行 → 落库 + 发事件。
 * 返回的内容会原样回灌给模型（所以失败信息也要写成人话，模型据此换方法）。
 */
async function runOneTool(
  deps: RunTurnDeps,
  sessionId: string,
  messageId: string,
  /** 发起这次调用的 Bot：审批与审计都要能回答"是谁想干的" */
  agentId: string | null,
  call: ToolCallPayload,
  signal: AbortSignal,
  /** 本回合这一轮实际投喂给模型的工具名。用于"未知工具"时给出可操作的提示 */
  availableNames: readonly string[],
): Promise<ToolResult> {
  const { messages, approvals, grants, audit, bus } = deps;
  const argsPreview = previewArgs(call.arguments);
  const startedAt = Date.now();

  // 审计三元组：判定结论、命中的规则、参数指纹。每个出口都通过 finish 落一行，
  // 所以"工具调用没写审计"在结构上不可能发生（《10-架构/04》§7 红线 3）。
  // 默认值是 deny 不是 allow：未知工具/坏 JSON/参数不合 schema 这三条出口根本没跑 decide()，
  // 事后翻审计把它们看成"系统放行过"是最坏的一种谎。
  let auditVerdict: "allow" | "ask" | "deny" = "deny";
  let auditRuleId = "not.evaluated";
  let auditFingerprint = "";

  const part = messages.appendPart({
    messageId,
    kind: "tool_call",
    content: JSON.stringify({ toolName: call.name, argsPreview, status: "running" } satisfies ToolPart),
  });
  bus.emit({
    type: "tool.call.started",
    sessionId,
    messageId,
    partId: part.id,
    toolName: call.name,
    argsPreview,
  });

  const finish = (
    result: ToolResult,
    status: Exclude<ToolPart["status"], "running">,
    summary: string,
  ): ToolResult => {
    const payload: ToolPart = { toolName: call.name, argsPreview, status, summary };
    messages.setPartContent(part.id, JSON.stringify(payload));
    audit.append({
      sessionId,
      messageId,
      toolName: call.name,
      argsPreview,
      fingerprint: auditFingerprint,
      verdict: auditVerdict,
      outcome: status === "ok" ? "ok" : status === "denied" ? "denied" : "error",
      ruleId: auditRuleId,
      durationMs: Date.now() - startedAt,
    });
    bus.emit({
      type: "tool.call.finished",
      sessionId,
      messageId,
      partId: part.id,
      toolName: call.name,
      status,
      summary,
      truncated: result.truncated ?? false,
    });
    return result;
  };

  const tool = getTool(call.name);
  if (!tool) {
    return finish(
      {
        // 不要说"可用工具"全量清单：模型会照着它直接调，然后第二次撞墙
        content: `没有名为「${call.name}」的工具。这一轮你能直接用：${availableNames.join("、")}。如果缺工具，先用 ${REQUEST_TOOLS_NAME} 申请。`,
        isError: true,
      },
      "error",
      "未知工具",
    );
  }

  let rawArgs: unknown;
  try {
    rawArgs = call.arguments.trim() === "" ? {} : JSON.parse(call.arguments);
  } catch {
    return finish({ content: `工具参数不是合法 JSON：${argsPreview}`, isError: true }, "error", "参数格式错");
  }

  const parsed = tool.inputSchema.safeParse(rawArgs);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(根)"}: ${i.message}`).join("；");
    return finish({ content: `工具参数不合法：${issues}`, isError: true }, "error", "参数不合法");
  }

  const fp = fingerprint(tool.name, parsed.data);
  const decideNow = (): ReturnType<typeof decide> =>
    decide({
      tool,
      args: parsed.data,
      tier: deps.tier,
      workspaceRoot: deps.workspaceRoot,
      fingerprint: fp,
      grants: grants.activeFingerprints(),
    });
  const decision = decideNow();
  auditFingerprint = fp;
  auditVerdict = decision.verdict;
  auditRuleId = decision.ruleId;

  if (decision.verdict === "deny") {
    return finish(
      { content: `这个操作被拒绝：${decision.reason}`, isError: true },
      "denied",
      decision.reason,
    );
  }

  if (decision.verdict === "ask") {
    const description = describeCall(tool.name, parsed.data);
    const approval = approvals.create({
      sessionId,
      agentId,
      toolName: tool.name,
      description,
      reason: decision.reason,
      argsPreview,
      argsRaw: JSON.stringify(parsed.data),
      fingerprint: fp,
      grantScope: decision.grantScope ?? null,
      ttlMs: APPROVAL_TTL_MS,
    });
    bus.emit({
      type: "approval.requested",
      sessionId,
      approvalId: approval.id,
      toolName: tool.name,
      description,
      // 事件 schema 限 200 字：理由里常拼着命令本身，长命令会让整帧校验失败、
      // 卡片根本出不来，回合只能干等超时。截断在发送端做，完整理由已经落库。
      reason: decision.reason.slice(0, 200),
      argsPreview,
      grantScope: approval.grantScope,
      expiresAt: approval.expiresAt,
    });

    const verdict = await deps.awaitApproval(approval.id, signal);

    if (verdict === "aborted") {
      // 用户点的是"停止"，不是"拒绝"：历史里记超时，不伪造一次否决。
      // 界面只需要把卡移除，事件枚举没有 aborted，沿用 deny 的移除语义。
      approvals.expire(approval.id);
      bus.emit({ type: "approval.resolved", sessionId, approvalId: approval.id, decision: "deny" });
      return finish({ content: "操作被用户中断了。", isError: true }, "denied", "已中断");
    }

    // 路由已经把它落成终态了（CAS）；这里再调一次是幂等兜底，不会覆盖
    approvals.decide(approval.id, verdict);

    if (verdict === "deny") {
      bus.emit({ type: "approval.resolved", sessionId, approvalId: approval.id, decision: verdict });
      return finish(
        { content: "用户拒绝了这个操作。不要重复同样的调用，换个方法或者先问清楚需求。", isError: true },
        "denied",
        "用户拒绝了",
      );
    }

    // 红线 8（《10-架构/04》§7）：批准到执行之间可能隔了几秒也可能隔了几小时，
    // 工作区里的符号链接和文件都可能已经换了。执行前重跑一次判定。
    //
    // 这一步必须在写授权之前：先写授权的话，复核会命中刚写进去的那一条
    // （ruleId 变成 grant.hit），与当初的规则不同——用户刚点"总是允许"，
    // 这次调用反而被自己的授权取消掉了。
    const recheck = decideNow();
    if (recheck.verdict === "deny" || (recheck.verdict === "ask" && recheck.ruleId !== decision.ruleId)) {
      auditVerdict = "deny";
      auditRuleId = "recheck.failed";
      bus.emit({ type: "approval.resolved", sessionId, approvalId: approval.id, decision: verdict });
      return finish(
        {
          content: `执行前的复核没通过，操作已取消：${recheck.reason}。请重新发起，让用户确认新的情况。`,
          isError: true,
        },
        "denied",
        "复核未通过",
      );
    }

    // 复核通过才落授权，并且仍然在 approval.resolved 之前：
    // 界面收到事件会立刻重拉授权列表，晚一步就会显示"点了总是允许却没有"。
    if (verdict === "always" && approval.grantScope) {
      grants.add({
        fingerprint: fp,
        toolName: tool.name,
        grantScope: approval.grantScope,
        ttlMs: grantTtl(approval.grantScope),
      });
    }
    bus.emit({ type: "approval.resolved", sessionId, approvalId: approval.id, decision: verdict });
  }

  try {
    const result = await tool.execute(parsed.data, {
      workspaceRoot: deps.workspaceRoot,
      tier: deps.tier,
      signal,
      jobs: deps.jobs,
    });
    return finish(
      result,
      result.isError ? "error" : "ok",
      summarize(result),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return finish({ content: `工具执行失败：${message}`, isError: true }, "error", "执行失败");
  }
}

/**
 * 把模型事件流接到取消信号上。
 *
 * 用户点"停止"时，真实的 HTTP 流会以 AbortError 结束。那不是故障，
 * 这里吞掉它，让回合照常走收尾逻辑（写完已产生的片段、发 completed）。
 */
async function* untilAborted<T>(source: AsyncIterable<T>, signal: AbortSignal): AsyncGenerator<T, void, void> {
  try {
    for await (const item of source) {
      if (signal.aborted) return;
      yield item;
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

/** 记住的授权有效期（《10-架构/04》§4.3）：命令 7 天，其余 30 天。 */
function grantTtl(scope: string): number {
  return scope === "command_text" ? 7 * 24 * 3600_000 : 30 * 24 * 3600_000;
}

/**
 * 从历史消息里收集最近实际调用过的工具名。
 *
 * 跨回合的连续性：用户上一句让它跑测试，这一句只说"看看结果"——文本里没有任何
 * 执行类关键词，但 read_process_output 必须还在，否则模型只能重新跑一遍，
 * 或者干脆说它看不到。
 */
function collectRecentTools(
  history: ReadonlyArray<{ parts: ReadonlyArray<{ kind: string; content: string }> }>,
): string[] {
  const names = new Set<string>();
  for (const message of history.slice(-6)) {
    for (const part of message.parts) {
      if (part.kind !== "tool_call") continue;
      try {
        const parsed = JSON.parse(part.content) as { toolName?: unknown };
        if (typeof parsed.toolName === "string") names.add(parsed.toolName);
      } catch {
        // 老数据或半截 JSON：丢掉这一次连续性就好，不影响正确性
      }
    }
  }
  return [...names];
}

/**
 * 解释一次 request_tools 申请，返回给模型看的回执。
 *
 * 三个桶必须分开说：能用的、权限不够的、名字写错的。混成一句"已申请"，
 * 模型下一轮看不到工具会继续申请，白烧两轮。
 */
function unlockRequestedTools(rawArguments: string, tier: PermissionTier, requested: Set<string>): string {
  const { names, unknown } = parseToolRequest(rawArguments);
  const granted: string[] = [];
  const blocked: string[] = [];
  for (const name of names) {
    const tool = getTool(name);
    if (!tool) continue;
    if (tierRank(tool.minTier) > tierRank(tier)) {
      blocked.push(name);
    } else {
      requested.add(name);
      granted.push(name);
    }
  }
  const parts = [
    granted.length > 0 ? `下一轮可以用：${granted.join("、")}` : "",
    blocked.length > 0 ? `当前权限档位用不了：${blocked.join("、")}` : "",
    unknown.length > 0 ? `没有这些工具：${unknown.join("、")}` : "",
  ].filter((text) => text.length > 0);
  return parts.length > 0 ? parts.join("；") : "没有可解锁的工具。";
}

/**
 * 一条历史消息进上下文时的正文。
 *
 * 单聊原样返回：assistant 就是"我"，模型不需要被告知。
 * 群聊必须标作者——七八条 assistant 混在一起，不标名字模型会以为
 * 那些话都是自己说的，接着就"接着自己上一句"往下编。
 */
function historyContent(message: MessageRow & { parts: ReadonlyArray<{ kind: string; content: string }> }, input: AssistantTurnInput): string {
  const text = message.parts
    .filter((p) => p.kind === "text")
    .map((p) => p.content)
    .join("");
  if (text === "" || message.role !== "assistant" || input.groupParticipants === undefined) {
    return text;
  }
  // 自己的话不加前缀。于是规则只有一条："有空格的就是别人说的"——
  // 比自己署自己的名字更好懂，也少一层"我为什么在叫自己名字"的噪声。
  if (message.authorAgentId === null || message.authorAgentId === input.authorAgentId) {
    return text;
  }
  const name = input.groupParticipants.find((p) => p.id === message.authorAgentId)?.name ?? "某位同事";
  return `「${name}」：${text}`;
}

function previewArgs(raw: string): string {
  const text = raw.trim();
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function describeCall(toolName: string, args: unknown): string {
  const a = args as Record<string, unknown>;
  if (toolName === "run_command") return `运行命令：${String(a["command"] ?? "")}`.slice(0, 400);
  if (typeof a["path"] === "string") return `${toolName}：${a["path"]}`.slice(0, 400);
  return toolName;
}

function summarize(result: ToolResult): string {
  if (result.isError) {
    const first = result.content.split("\n")[0] ?? result.content;
    return first.slice(0, 200);
  }
  if (result.meta?.exitCode !== undefined) return `退出码 ${result.meta.exitCode}`;

  // 短结果直接给原文：写文件返回的「已覆盖 notes.md（+2 −1 行）」正是用户想看的那句话，
  // 一律换成「2 行输出」等于把信息扔了
  const text = result.content.trim();
  if (text.length > 0 && text.length <= 200) return text;
  return `${text.split("\n").length} 行输出`;
}
