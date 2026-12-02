import type { DomainEvent } from "@hibot/protocol";

/**
 * SSE 事件帧的手写校验器。
 *
 * 为什么不用协议里的 zod：只要渲染器引用一次 `DomainEventSchema`，整条 zod 运行时
 * 就进首屏（实测 50.6KB gzip，占 260KB 预算的五分之一）。而这里要挡的其实只有一件事
 * ——"宿主与渲染器对同一份契约的字段错位"，不需要 zod 的完整能力。
 *
 * 与唯一真相（packages/protocol/src/events.ts）不许漂的闸在 event-parse.spec.ts：
 * 它拿协议 schema 造合法样本、做"删字段"变异，逐个对照两份实现的判定。
 * 所以别只改这里：events.ts 加字段，那个契约测试会红。
 *
 * 故意没校验的地方（宁可不校验也不要丢帧）：
 * - 长度上限（description≤500 / reason≤200 / argsPreview≤1000 等）：那是宿主侧的文案护栏，
 *   不是结构契约；为一条超长文案丢掉整帧，用户看到的就是消息永远缺一块。
 * - 多余的未知字段：不认识就忽略。zod 默认也是 strip，行为一致，只是这里不重建对象。
 */

type Frame = Record<string, unknown>;

/** JSON 对象：null 与数组都不算（帧必须是一个对象字面量） */
function isRecord(value: unknown): value is Frame {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 计数：非负整数。协议里是 .int().nonnegative()，0 合法，别按"正整数"收紧 */
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** 整数（可为负）：createdAt / expiresAt 在协议里只要求 int */
function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string";
}

function isFlag(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isTextOrNull(value: unknown): boolean {
  return value === null || isText(value);
}

/**
 * 委派信息：可选（旧宿主没有这一帧字段）。有值就必须三件齐全——
 * 缺 byName 界面上只能写"某位同事"，缺 reason 就点不开"为什么叫我"。
 */
function isDelegation(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (isRecord(value) && isText(value.byAgentId) && isText(value.byName) && isText(value.reason))
  );
}

const PART_KINDS: ReadonlySet<string> = new Set(["text", "reasoning", "tool_call", "attachment", "compaction"]);

function isPartKind(value: unknown): boolean {
  return typeof value === "string" && PART_KINDS.has(value);
}

const GRANT_SCOPES: ReadonlySet<string> = new Set(["exact_args", "command_text", "path", "host"]);

/** 允许"记住"的粒度；null = 不提供记住按钮（密钥/递归删除/系统目录） */
function isGrantScope(value: unknown): boolean {
  return value === null || (typeof value === "string" && GRANT_SCOPES.has(value));
}

/** message.created 里那条消息：parts 在服务端一次成形，少一个字段界面就画不出气泡 */
function isMessageBody(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!isText(value.id) || !isText(value.sessionId)) return false;
  if (value.role !== "user" && value.role !== "assistant" && value.role !== "system") return false;
  if (!isTextOrNull(value.authorAgentId)) return false;
  if (!isDelegation(value.delegation)) return false;
  if (!isInteger(value.createdAt)) return false;
  if (!Array.isArray(value.parts)) return false;
  return value.parts.every(
    (part) => isRecord(part) && isText(part.id) && isPartKind(part.kind) && isText(part.content),
  );
}

/** 回合用量：模型没回 usage 时宿主发 null，不是省略字段 */
function isUsage(value: unknown): boolean {
  if (value === null) return true;
  if (!isRecord(value)) return false;
  if (!isCount(value.inputTokens) || !isCount(value.outputTokens)) return false;
  // cachedTokens 可选：缺席（含手搓对象里的 undefined）与数字都算合契约
  return value.cachedTokens === undefined || isCount(value.cachedTokens);
}

type Check = (frame: Frame) => boolean;

/**
 * 每个事件类型一个判定函数，键就是`type` 的判别值。
 *
 * 分支顺序与 packages/protocol/src/events.ts 里那条判别联合的分支一一对应，
 * 信封字段（seq / at）在 parseDomainEvent 里统一判，不在这里重复。
 */
const CHECKS: Readonly<Record<string, Check>> = {
  "message.created": (e) => isText(e.sessionId) && isMessageBody(e.message),
  "message.part.delta": (e) =>
    isText(e.sessionId) && isText(e.messageId) && isText(e.partId) && isPartKind(e.kind) && isText(e.delta),
  "message.part.completed": (e) =>
    isText(e.sessionId) && isText(e.messageId) && isText(e.partId) && isPartKind(e.kind),
  "message.part.updated": (e) =>
    isText(e.sessionId) && isText(e.messageId) && isText(e.partId) && isPartKind(e.kind) && isText(e.content),
  "message.completed": (e) => isText(e.sessionId) && isText(e.messageId) && isUsage(e.usage),
  "tool.call.started": (e) =>
    isText(e.sessionId) && isText(e.messageId) && isText(e.partId) && isText(e.toolName) && isText(e.argsPreview),
  "tool.call.finished": (e) =>
    isText(e.sessionId) &&
    isText(e.messageId) &&
    isText(e.partId) &&
    isText(e.toolName) &&
    (e.status === "ok" || e.status === "error" || e.status === "denied") &&
    isText(e.summary) &&
    isFlag(e.truncated),
  "approval.requested": (e) =>
    isText(e.sessionId) &&
    isText(e.approvalId) &&
    isText(e.agentName) &&
    isText(e.toolName) &&
    isText(e.description) &&
    isText(e.reason) &&
    isText(e.argsPreview) &&
    isTextOrNull(e.targetPath) &&
    isText(e.impact) &&
    isFlag(e.highRisk) &&
    isGrantScope(e.grantScope) &&
    isInteger(e.expiresAt),
  "approval.resolved": (e) =>
    isText(e.sessionId) &&
    isText(e.approvalId) &&
    // revoked：复核没过、操作没执行。少这一个值，那一帧会被整条丢掉——卡片永远留在界面上
    (e.decision === "once" ||
      e.decision === "task" ||
      e.decision === "always" ||
      e.decision === "deny" ||
      e.decision === "revoked"),
  "agent.typing": (e) => isText(e.sessionId) && isText(e.agentId) && isFlag(e.active),
  "health.warning": (e) => isText(e.code) && isText(e.message),
  error: (e) => isText(e.code) && isText(e.message) && isFlag(e.retryable),
};

/**
 * 校验一帧 SSE 的 data。合契约返回事件本身，不合契约返回 null（调用方丢弃该帧）。
 *
 * 不认识的事件类型一律丢：旧宿主 + 新 UI 时，多出来的分支渲染器根本不会处理。
 */
export function parseDomainEvent(raw: unknown): DomainEvent | null {
  if (!isRecord(raw)) return null;

  const { type, seq, at } = raw;
  if (typeof type !== "string") return null;
  // 用 hasOwn 而不是直接查表：type 是帧里来的任意字符串，"constructor"/"toString"
  // 会撞上 Object.prototype 拿到一个非校验函数，于是垃圾帧被当成合法帧放过去。
  if (!Object.hasOwn(CHECKS, type)) return null;
  // 信封字段（events.ts 的 envelope）：seq 用于续传，at 用于排序，缺一个都没法用
  if (!isCount(seq) || !isCount(at)) return null;

  const check = CHECKS[type];
  if (check === undefined || !check(raw)) return null;

  // 校验通过就原样返回：不做 zod 那种 strip 重建，省一次深拷贝（多余字段类型上看不见，也没人读）
  return raw as DomainEvent;
}
