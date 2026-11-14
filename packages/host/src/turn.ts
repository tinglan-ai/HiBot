import type { ChatMessage, LlmProvider, ToolCallPayload } from "@hibot/llm";
import {
  decide,
  fingerprint,
  getTool,
  toOpenAiTools,
  type JobService,
  type PermissionTier,
  type ToolResult,
} from "@hibot/tools";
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
  awaitApproval: (approvalId: string, signal: AbortSignal) => Promise<"once" | "always" | "deny">;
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
export async function runTurn(
  deps: RunTurnDeps,
  input: RunTurnInput,
): Promise<{ assistantMessageId: string }> {
  const { messages, bus } = deps;

  const { message: userMessage, created } = messages.append({
    sessionId: input.sessionId,
    role: "user",
    clientMessageId: input.clientMessageId,
  });
  if (created) {
    const userPart = messages.appendPart({
      messageId: userMessage.id,
      kind: "text",
      content: input.userText,
    });
    bus.emit({
      type: "message.created",
      sessionId: input.sessionId,
      message: {
        id: userMessage.id,
        sessionId: input.sessionId,
        role: "user",
        createdAt: userMessage.createdAt,
        parts: [{ id: userPart.id, kind: "text", content: userPart.content }],
      },
    });
  }

  // 会话的 updated_at 必须跟着消息走：会话列表按它排序，Bot 列表的"最后活跃"也读它。
  // 漏掉这一行，聊过的会话永远排在后面，界面上看起来像"没动静"。
  deps.sessions.touch(input.sessionId);

  const assistant = messages.append({ sessionId: input.sessionId, role: "assistant" }).message;
  bus.emit({
    type: "message.created",
    sessionId: input.sessionId,
    message: {
      id: assistant.id,
      sessionId: input.sessionId,
      role: "assistant",
      createdAt: assistant.createdAt,
      parts: [],
    },
  });

  const signal = input.signal ?? new AbortController().signal;

  // 组装上下文：系统提示 + 最近历史（含刚写入的用户消息）
  const history = messages.listBySession(input.sessionId, input.historyLimit ?? 30);
  const chatMessages: ChatMessage[] = [
    ...(input.systemPrompt ? [{ role: "system" as const, content: input.systemPrompt }] : []),
    ...history.map((m) => ({
      role: m.role,
      content: m.parts
        .filter((p) => p.kind === "text")
        .map((p) => p.content)
        .join(""),
    })),
  ].filter((m) => m.content.length > 0);

  // 累加器而不是可空对象：?/?? 在循环里的窄化会让 TS 退化成 never
  let inTokens = 0;
  let outTokens = 0;
  let cachedTokens: number | undefined;
  const tools = toOpenAiTools();

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    let textPartId: string | null = null;
    let reasoningPartId: string | null = null;
    let roundText = "";
    const pending = new Map<number, { id: string; name: string; args: string }>();

    for await (const event of untilAborted(
      input.provider.chat({ model: input.model, messages: chatMessages, tools, signal }),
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

    for (const call of calls) {
      if (signal.aborted) break;
      const result = await runOneTool(deps, input.sessionId, assistant.id, call, signal);
      chatMessages.push({ role: "tool", toolCallId: call.id, content: result.content });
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
  call: ToolCallPayload,
  signal: AbortSignal,
): Promise<ToolResult> {
  const { messages, approvals, grants, audit, bus } = deps;
  const argsPreview = previewArgs(call.arguments);
  const startedAt = Date.now();

  // 审计三元组：判定结论、命中的规则、参数指纹。每个出口都通过 finish 落一行，
  // 所以"工具调用没写审计"在结构上不可能发生（《10-架构/04》§7 红线 3）。
  let auditVerdict: "allow" | "ask" | "deny" = "allow";
  let auditRuleId = "unparsed";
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
      { content: `没有名为「${call.name}」的工具。可用工具：${toOpenAiTools().map((t) => t.function.name).join("、")}`, isError: true },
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
      reason: decision.reason,
      argsPreview,
      grantScope: approval.grantScope,
      expiresAt: approval.expiresAt,
    });

    const verdict = await deps.awaitApproval(approval.id, signal);
    approvals.decide(approval.id, verdict);

    // 授权必须在事件之前落库：界面收到 approval.resolved 会立刻重拉授权列表，
    // 这里晚一步，用户就会看到"我明明点了总是允许，列表里却没有"。
    if (verdict === "always" && approval.grantScope) {
      grants.add({
        fingerprint: fp,
        toolName: tool.name,
        grantScope: approval.grantScope,
        ttlMs: grantTtl(approval.grantScope),
      });
    }

    bus.emit({ type: "approval.resolved", sessionId, approvalId: approval.id, decision: verdict });

    if (verdict === "deny") {
      return finish(
        { content: "用户拒绝了这个操作。不要重复同样的调用，换个方法或者先问清楚需求。", isError: true },
        "denied",
        "用户拒绝了",
      );
    }
    // 红线 8（《10-架构/04》§7）：批准到执行之间可能隔了几秒也可能隔了几小时，
    // 工作区里的符号链接和文件都可能已经换了。执行前重跑一次判定，
    // 规则变了（比如原来在工作区内、现在指向外面）就不执行。
    const recheck = decideNow();
    if (recheck.verdict === "deny" || recheck.ruleId !== decision.ruleId) {
      auditVerdict = "deny";
      auditRuleId = "recheck.failed";
      return finish(
        {
          content: `执行前的复核没通过，操作已取消：${recheck.reason}。请重新发起，让用户确认新的情况。`,
          isError: true,
        },
        "denied",
        "复核未通过",
      );
    }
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
