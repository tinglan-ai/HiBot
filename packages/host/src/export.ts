import {
  EXPORT_FORMAT_VERSION,
  EXPORT_MAX_BYTES,
  EXPORT_MAX_IMAGE_BYTES,
  EXPORT_MAX_IMAGE_TOTAL_BYTES,
  type ExportApproval,
  type ExportAuditEntry,
  type ExportBot,
  type ExportBundle,
  type ExportBundleMeta,
  type ExportImage,
  type ExportMessage,
  type ExportProvider,
  type ExportScope,
  type ExportSession,
  type ExportTaskArtifact,
  type ExportTaskRun,
  type ExportTaskStep,
  type ExportUiPrefs,
  type ExportUsageDay,
} from "@hibot/protocol";
import type { ImportInput, TransferSnapshot } from "@hibot/store";
import { localDayKey } from "./usage.js";
import type { ProviderConfig } from "./config.js";

/**
 * 导出包 / 导入包的纯逻辑（M3「可靠」：数据是我的，能拿走）。
 *
 * 这里只有"把库里的行变成 JSON"和"把 JSON 变回可导入的形状"，不碰数据库、
 * 不碰文件系统——所有硬约束（不含密钥、合并不覆盖、版本不认识就拒绝）都能
 * 不启进程直接测，而它们恰恰是最不能靠手点验一遍的东西。
 */

/** 导出包里那句必须跟着数据走的话：换台电脑打开时，用户只剩这一个提示 */
export const EXPORT_KEY_NOTE =
  "包里没有任何密钥或密钥尾号。换台电脑导入后，要在「设置 → 网关」里重新填 API Key 才能对话。";

/**
 * 网关地址里如果写进了账号密码（https://user:pass@host），导出时抹掉。
 *
 * 这不算"配置"的一部分而算密钥：URL 里的 userinfo 是能直接拿去登网关的凭据，
 * 而用户在界面上根本看不见它（输入框里那串太长）。路径与查询参数保留——
 * 有些自建网关把租户写在路径里，抹掉就连不上了。
 */
export function stripUrlCredentials(baseURL: string): string {
  try {
    const url = new URL(baseURL);
    if (url.username === "" && url.password === "") return baseURL;
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    // 不是合法 URL（用户可能还没填完）：原样带出，不猜
    return baseURL;
  }
}

/** 包里的网关：只有地址、模型名、是不是默认。keyId 与尾号一律不出现 */
export function toExportProviders(config: {
  providers: ProviderConfig[];
  defaultProviderId: string | null;
}): ExportProvider[] {
  return config.providers.map((provider) => ({
    name: provider.name,
    baseURL: stripUrlCredentials(provider.baseURL),
    model: provider.model,
    isDefault: provider.id === config.defaultProviderId,
  }));
}

/** 两位补零。提到模块作用域：每次拼时间戳都新建一个闭包没有意义 */
const pad2 = (value: number): string => String(value).padStart(2, "0");

/** 本地日期时间，给 CSV 里的人看：ISO 带 T 和 Z 在表格里读起来很费劲 */
export function csvTimestamp(at: number): string {
  const date = new Date(Number.isFinite(at) ? at : 0);
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  );
}

/**
 * CSV 转义（RFC 4180）。
 *
 * 逗号、引号、换行都要包起来并把引号翻倍：args_preview 里出现一条带引号的命令
 * 是常态，不转义的话从那一行开始整个表格的列都会错位，而且看起来"就是数据坏了"。
 */
export function csvCell(value: string): string {
  return /[",\r\n]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/**
 * 审计 CSV。
 *
 * 只放脱敏后的 args_preview，绝不放完整参数（红线 10）：这张表会被直接拖进 Excel、
 * 发给别人看，而一次 run_command 的完整参数里可能有口令。
 */
export function toAuditCsv(
  rows: Array<TransferSnapshot["audit"][number] & { botName: string | null }>,
): string {
  const header = ["时间", "Bot", "工具", "判定", "结论", "规则", "耗时(ms)", "参数预览"];
  const lines = [header.map(csvCell).join(",")];
  for (const row of rows) {
    lines.push(
      [
        csvTimestamp(row.createdAt),
        row.botName ?? "—",
        row.toolName,
        row.verdict,
        row.outcome,
        row.ruleId,
        row.durationMs === null ? "" : String(row.durationMs),
        row.argsPreview,
      ]
        .map(csvCell)
        .join(","),
    );
  }
  // 开头那个 \uFEFF 是给 Excel 的：没有它，UTF-8 的中文在中文 Windows 上会变成乱码，
  // 而"导出打不开"和"导出没做"在用户眼里是一回事。行尾用 CRLF 同理（RFC 4180）
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

/** 一天的用量。同一天的多条事件合成一行，日期用本地时区（和用量页口径一致） */
export function toUsageDays(
  events: Array<{ createdAt: number; promptTokens: number; completionTokens: number }>,
): ExportUsageDay[] {
  const byDay = new Map<string, ExportUsageDay>();
  for (const event of events) {
    const day = localDayKey(event.createdAt);
    const bucket = byDay.get(day) ?? { day, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    // 坏值按 0：一条 NaN 会让整天显示 NaN tokens，用户会以为整个功能坏了
    const prompt = Number.isFinite(event.promptTokens) && event.promptTokens > 0 ? event.promptTokens : 0;
    const completion =
      Number.isFinite(event.completionTokens) && event.completionTokens > 0 ? event.completionTokens : 0;
    bucket.promptTokens += prompt;
    bucket.completionTokens += completion;
    bucket.totalTokens = bucket.promptTokens + bucket.completionTokens;
    byDay.set(day, bucket);
  }
  // 按日期正序：导出包是给人看的，时间倒着排读起来别扭
  return [...byDay.values()].toSorted((a, b) => a.day.localeCompare(b.day));
}

export interface BuildBundleInput {
  scope: ExportScope;
  appVersion: string;
  exportedAt: number;
  snapshot: TransferSnapshot;
  providers: { providers: ProviderConfig[]; defaultProviderId: string | null };
  ui: ExportUiPrefs | null;
  usage: Array<{ createdAt: number; promptTokens: number; completionTokens: number }>;
  /**
   * 这个 Bot 的记忆原文（Markdown）。不传 = 这台机器上没开记忆功能（老库/测试）。
   *
   * 记忆是用户数据的一部分：导出包不带它，用户换个电脑就发现"同事还在，但它忘了
   * 我之前说过什么"——而界面上不会有任何提示。
   */
  memoryOf?: (agentId: string) => string;
}

/**
 * 组装导出包。
 *
 * config 只带"这台机器怎么配的"（Bot、网关地址、界面偏好）：用户想把自己的
 * 同事接到另一台电脑上，不想顺手把那台机器上没有的聊天记录也搬过去。
 * full 在这些之外再带上会话、消息、任务、审批、审计与按天用量。
 */
export function buildExportBundle(input: BuildBundleInput): ExportBundle {
  const snapshot = input.snapshot;
  // Bot 名字是所有跨表引用的锚：id 换台机器就失效，名字是用户在界面上认得的东西
  const nameById = new Map(snapshot.agents.map((agent) => [agent.id, agent.name]));
  const providerNameById = new Map(
    input.providers.providers.map((provider) => [provider.id, provider.name]),
  );

  const bots: ExportBot[] = snapshot.agents.map((agent) => {
    const memory = input.memoryOf?.(agent.id) ?? "";
    return {
      name: agent.name,
      emoji: agent.emoji,
      avatar: agent.avatar,
      persona: agent.persona,
      model: agent.model,
      providerName: agent.providerId === null ? null : (providerNameById.get(agent.providerId) ?? null),
      tier: agent.tier,
      createdAt: agent.createdAt,
      updatedAt: agent.updatedAt,
      // 空记忆不写空串：包里的字段越少越好读，而空串和 null 对导入端是一回事
      ...(memory.trim() === "" ? {} : { memory }),
    };
  });

  const providers = toExportProviders(input.providers);
  const meta: ExportBundleMeta = {
    formatVersion: EXPORT_FORMAT_VERSION,
    scope: input.scope,
    exportedAt: input.exportedAt,
    appVersion: input.appVersion,
    counts: {
      providers: providers.length,
      bots: bots.length,
    },
    notes: [EXPORT_KEY_NOTE],
  };

  if (input.scope === "config") {
    return { meta, providers, bots, ui: input.ui };
  }

  const sessions: ExportSession[] = snapshot.sessions.map((session) => ({
    id: session.id,
    botName: nameById.get(session.agentId) ?? "",
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    participants: snapshot.participants
      .filter((row) => row.sessionId === session.id)
      .map((row) => nameById.get(row.agentId) ?? "")
      // 名字查不到的参与者（Bot 被硬删过）不写空串，宁可少一个人
      .filter((name) => name !== ""),
    // 群策略跟着会话走：只带 id 与标题的话，导入后群里每句话都会唤醒所有人
    replyPolicy: session.replyPolicy,
  }));

  const messages: ExportMessage[] = snapshot.messages.map((message) => {
    // 委派者只写名字：id 换台机器就失效。查不到（Bot 被硬删）就整条委派信息记 null，
    // 不拿一个空名字占位——那会让导入端以为委派者是"某位已不存在的同事"
    const byBotName =
      message.delegatedByAgentId === null ? undefined : nameById.get(message.delegatedByAgentId);
    return {
      id: message.id,
      sessionId: message.sessionId,
      role: message.role,
      seq: message.seq,
      authorBotName: message.authorAgentId === null ? null : (nameById.get(message.authorAgentId) ?? null),
      createdAt: message.createdAt,
      completedAt: message.completedAt,
      parts: message.parts,
      delegation:
        byBotName === undefined ? null : { byBotName, reason: message.delegationReason ?? "" },
    };
  });

  // 步骤与产物跟着它们的任务一起走：分开成两张平表的话，读包的人还得自己 join
  const taskRuns: ExportTaskRun[] = snapshot.taskRuns.map((task) => ({
    sessionId: task.sessionId,
    botName: task.agentId === null ? null : (nameById.get(task.agentId) ?? null),
    command: task.command,
    status: task.status,
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    exitCode: task.exitCode,
    outputBytes: task.outputBytes,
    steps: task.steps,
    artifacts: task.artifacts,
  }));

  const approvals: ExportApproval[] = snapshot.approvals.map((approval) => ({
    sessionId: approval.sessionId,
    botName: approval.agentId === null ? null : (nameById.get(approval.agentId) ?? null),
    toolName: approval.toolName,
    description: approval.description,
    reason: approval.reason,
    argsPreview: approval.argsPreview,
    status: approval.status,
    createdAt: approval.createdAt,
    decidedAt: approval.decidedAt,
  }));

  const audit: ExportAuditEntry[] = snapshot.audit.map((row) => ({
    sessionId: row.sessionId,
    messageId: row.messageId,
    toolName: row.toolName,
    argsPreview: row.argsPreview,
    verdict: row.verdict,
    outcome: row.outcome,
    ruleId: row.ruleId,
    durationMs: row.durationMs,
    createdAt: row.createdAt,
  }));

  const usage = toUsageDays(input.usage);

  meta.counts = {
    ...meta.counts,
    sessions: sessions.length,
    messages: messages.length,
    messageParts: messages.reduce((sum, message) => sum + message.parts.length, 0),
    taskRuns: taskRuns.length,
    taskSteps: taskRuns.reduce((sum, task) => sum + (task.steps?.length ?? 0), 0),
    taskArtifacts: taskRuns.reduce((sum, task) => sum + (task.artifacts?.length ?? 0), 0),
    approvals: approvals.length,
    audit: audit.length,
    usageDays: usage.length,
  };

  return { meta, providers, bots, ui: input.ui, sessions, messages, taskRuns, approvals, audit, usage };
}

/**
 * 消息片段里的图引用：attachment 的 content 是
 * `{"kind":"image","url":"/v1/blobs/<sha256>","alt"?,...}`，这里只认那个 url。
 */
const BLOB_URL_PATTERN = /^\/v1\/blobs\/([a-f0-9]{64})$/u;
const IMAGE_ID_PATTERN = /^[a-f0-9]{64}$/u;

/** 一张候选图：id 与它在磁盘上的字节数（字节数由宿主量，这里只负责挑） */
export interface ExportImageSize {
  id: string;
  bytes: number;
}

/** 一类跳过原因 + 张数："有 N 张图没有随包导出：<原因>" */
export interface ExportImageSkipped {
  reason: string;
  count: number;
}

export interface ExportImageSelection {
  /** 装得下的那些 id，顺序 = 消息顺序 */
  take: string[];
  /** 没装下的张数与原因（一行一类：界面上那就是一句话） */
  skipped: ExportImageSkipped[];
}

/** "8MB" 这种给人看的量级：上限都是整数 MB，界面上不该出现 8388608 */
const megabytes = (bytes: number): string => `${Math.floor(bytes / 1024 / 1024)}MB`;

/**
 * 包里被引用到的生图 id（按消息顺序、去重）。
 *
 * 只认 attachment 片段里能解析出 `/v1/blobs/<64 位 hex>` 的那种：url 是唯一稳定的引用，
 * alt / width / path 都只是显示用的。**没被任何消息引用的 blob 不进包**——那是垃圾
 * （会话被删了、或者生成失败留下的半截），不该跟着用户的数据一起搬。
 *
 * 解析不出来的一律当"不是图"：一段手改坏的 JSON 不该让整个导出失败。
 */
export function collectImageIds(messages: readonly ExportMessage[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.kind !== "attachment") continue;
      const id = imageIdOfPart(part.content);
      if (id === null || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function imageIdOfPart(content: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const url = parsed["url"];
  if (typeof url !== "string") return null;
  return BLOB_URL_PATTERN.exec(url)?.[1] ?? null;
}

/**
 * "这个包还剩多少空间能装图"（解码后的字节）。
 *
 * 图片进包要 base64（比原字节大 4/3），所以剩余空间按 3/4 折算。两个下限：
 * 包已经满了（room ≤ 0）就一个字节都不再装——宁可不带图，也不能让整个导出变成 400；
 * 包再空也不超过 40MB 的硬上限。
 */
export function imageBudgetFor(roomBytes: number): number {
  return Math.max(0, Math.min(EXPORT_MAX_IMAGE_TOTAL_BYTES, Math.floor((roomBytes * 3) / 4)));
}

/**
 * 从候选里挑出装得进包的图。
 *
 * 两条硬上限（解码后的字节）：单张 8MB、总量 40MB。超了就**跳过**，绝不把包搞坏：
 * 引用它的消息片段照旧留在包里，用户看到的是一张裂图加一句为什么，
 * 而不是"导出的文件打不开、什么都没搬走"。
 *
 * totalBudgetBytes 平时就是 40MB；宿主也会传一个更小的值——图片进包要 base64（大 4/3），
 * 而包本身还有 50MB 的硬上限：空间不够时宁可不带图，也不能让整个导出变成 400。
 */
export function selectExportImages(
  candidates: readonly ExportImageSize[],
  totalBudgetBytes: number = EXPORT_MAX_IMAGE_TOTAL_BYTES,
): ExportImageSelection {
  const take: string[] = [];
  let oversized = 0;
  let overBudget = 0;
  let used = 0;
  for (const candidate of candidates) {
    if (candidate.bytes > EXPORT_MAX_IMAGE_BYTES) {
      oversized += 1;
      continue;
    }
    if (used + candidate.bytes > totalBudgetBytes) {
      overBudget += 1;
      continue;
    }
    used += candidate.bytes;
    take.push(candidate.id);
  }
  const skipped: ExportImageSkipped[] = [];
  if (oversized > 0) {
    skipped.push({ count: oversized, reason: `单张超过 ${megabytes(EXPORT_MAX_IMAGE_BYTES)}` });
  }
  if (overBudget > 0) {
    skipped.push({
      count: overBudget,
      reason:
        totalBudgetBytes >= EXPORT_MAX_IMAGE_TOTAL_BYTES
          ? `图片合计超过 ${megabytes(EXPORT_MAX_IMAGE_TOTAL_BYTES)}`
          : `包本身快到 ${megabytes(EXPORT_MAX_BYTES)} 了，剩下的空间装不下这些图`,
    });
  }
  return { take, skipped };
}

/**
 * 把图片与"有几张没带走"塞进包（纯函数：字节已经由宿主读完传进来）。
 *
 * 一张图都没有的时候**一个字段都不加**：没生过图的用户拿到的包和以前一模一样，
 * 历史包与新包在形状上没有差别。
 */
export function attachImages(
  bundle: ExportBundle,
  images: readonly ExportImage[],
  skipped: readonly ExportImageSkipped[],
): ExportBundle {
  if (images.length === 0 && skipped.length === 0) return bundle;
  const notes = [...(bundle.meta.notes ?? [])];
  for (const row of skipped) {
    // 这句话要跟着包走：用户换台机器导入之后才知道"当时有几张图没带走"，
    // 而不是对着一张裂图去猜为什么。
    notes.push(`有 ${row.count} 张图没有随包导出：${row.reason}。`);
  }
  return {
    ...bundle,
    ...(images.length === 0 ? {} : { images: [...images] }),
    meta: {
      ...bundle.meta,
      counts: { ...bundle.meta.counts, images: images.length },
      ...(notes.length === 0 ? {} : { notes }),
    },
  };
}

/**
 * 包里的一段 base64 → 字节；坏 base64 就是 null。
 *
 * `Buffer.from(text, "base64")` 会**静默丢掉非法字符**：坏串解出来是"短一截的图"，
 * 接着哈希自然对不上，用户看到的原因就成了"内容与 id 对不上"——而真实原因是串坏了。
 * 回写一次再比，这两种原因才分得开（导入结果里它们是两类）。
 */
export function decodeImageBase64(text: string): Uint8Array | null {
  const clean = text.replace(/\s+/gu, "");
  if (clean === "") return null;
  const bytes = Buffer.from(clean, "base64");
  return bytes.toString("base64") === clean ? bytes : null;
}

/** 解析结果：要么是一个能导入的包，要么是一句能直接给用户看的原因 */
export type ParseOutcome =
  | { ok: true; bundle: ExportBundle; invalidImages: number }
  | { ok: false; error: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);

const asNumber = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

/** 允许 null 的数值字段：null 与"不是数字"一律变成 null（语义是"没有"） */
const asNumberOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const ROLES = new Set(["user", "assistant", "system"]);
const PART_KINDS = new Set(["text", "reasoning", "tool_call", "attachment", "compaction"]);
const TIERS = new Set(["readonly", "workspace", "full"]);
const REPLY_POLICIES = new Set(["all", "primary"]);
const TASK_STATUSES = new Set(["running", "done", "failed", "killed", "interrupted"]);
const STEP_STATUSES = new Set(["ok", "error", "denied"]);

/**
 * 读一个导入包。
 *
 * 输入是**外部文件**，可能来自另一台机器、另一个版本、或者用户手改坏的 JSON，
 * 所以这里逐字段挑，而不是 as 一下就去写库。
 * 版本不认识就拒绝：猜字段的结果是把别人的数据写成我们的形状，比拒绝更糟。
 */
export function parseImportBundle(raw: unknown): ParseOutcome {
  if (!isRecord(raw)) return { ok: false, error: "这个文件不是 HiBot 的导出包（顶层不是对象）。" };
  const meta = raw["meta"];
  if (!isRecord(meta)) return { ok: false, error: "这个文件不是 HiBot 的导出包（没有 meta）。" };

  const formatVersion = meta["formatVersion"];
  if (typeof formatVersion !== "number") {
    return { ok: false, error: "导出包里没有 formatVersion，认不出是哪一版格式。" };
  }
  if (formatVersion !== EXPORT_FORMAT_VERSION) {
    // 两个方向要分开说：比我们新就得先升级 HiBot（它的字段我们完全不认识，
    // 硬按这一版读只会把别人的数据写成我们的形状），比我们旧则要重新导一次。
    const newer = formatVersion > EXPORT_FORMAT_VERSION;
    const source = newer ? "来自更新版本的 HiBot" : "是旧版 HiBot 导出的";
    // 冒号后那句话才是用户下一步要做的：只说"版本不对"他会一直点重试
    const advice = newer ? "先升级 HiBot 再导入。" : "用这一版 HiBot 重新导出一次再导入。";
    return {
      ok: false,
      error: `这个包${source}（第 ${formatVersion} 版格式，这版 HiBot 只认识第 ${EXPORT_FORMAT_VERSION} 版）：${advice}`,
    };
  }

  const scope = meta["scope"];
  if (scope !== "full" && scope !== "config") {
    return { ok: false, error: "导出包的 scope 不是 full 或 config，认不出里面有什么。" };
  }

  const rawBots = raw["bots"];
  if (!Array.isArray(rawBots)) return { ok: false, error: "导出包里没有 bots 列表。" };

  const bots: ExportBot[] = [];
  for (const item of rawBots) {
    if (!isRecord(item)) return { ok: false, error: "导出包里的 bots 有条目不是对象。" };
    const name = asString(item["name"]).trim();
    if (name === "") return { ok: false, error: "导出包里有 Bot 没有名字，没法判断重名。" };
    const tier = asString(item["tier"]);
    bots.push({
      name,
      emoji: asString(item["emoji"], "🤖"),
      avatar: typeof item["avatar"] === "string" ? item["avatar"] : null,
      persona: asString(item["persona"]),
      model: typeof item["model"] === "string" ? item["model"] : null,
      providerName: typeof item["providerName"] === "string" ? item["providerName"] : null,
      tier: TIERS.has(tier) ? (tier as ExportBot["tier"]) : "workspace",
      createdAt: asNumber(item["createdAt"], Date.now()),
      updatedAt: asNumber(item["updatedAt"], Date.now()),
      // 记忆是可选的：第 2 版格式之前的包没有它，读成 null 而不是空串——
      // "包里没这个字段"和"这个同事什么都没记"对导入端是同一件事，但不该假装读到了一段空文本
      ...(typeof item["memory"] === "string" ? { memory: item["memory"] } : { memory: null }),
    });
  }

  const counts: Record<string, number> = {};
  const rawCounts = meta["counts"];
  if (isRecord(rawCounts)) {
    for (const [key, value] of Object.entries(rawCounts)) {
      if (typeof value === "number" && Number.isFinite(value)) counts[key] = value;
    }
  }

  const bundle: ExportBundle = {
    meta: {
      formatVersion: EXPORT_FORMAT_VERSION,
      scope,
      exportedAt: asNumber(meta["exportedAt"], 0),
      appVersion: asString(meta["appVersion"], "unknown"),
      counts,
      ...(Array.isArray(meta["notes"])
        ? { notes: meta["notes"].filter((line): line is string => typeof line === "string") }
        : {}),
    },
    providers: Array.isArray(raw["providers"])
      ? raw["providers"].filter(isRecord).map((provider) => ({
          name: asString(provider["name"]),
          baseURL: asString(provider["baseURL"]),
          model: asString(provider["model"]),
          isDefault: provider["isDefault"] === true,
        }))
      : [],
    bots,
    ui: null,
  };

  /**
   * 生图结果：协议层只认形状（id 是 64 位小写 hex、bytesBase64 是字符串）。
   *
   * 大小与哈希由宿主侧再判一次——那是"这张图能不能落盘"的事，不是"这个包长什么样"的事。
   * 形状不对的条目在这里就丢掉，但**数出来**：导入结果里要能说清"有几张没进来，
   * 是因为条目本身就是坏的"，而不是让它们静默消失（用户以为图都在）。
   */
  const rawImages = raw["images"];
  const images: ExportImage[] = [];
  let invalidImages = 0;
  if (Array.isArray(rawImages)) {
    for (const item of rawImages) {
      const id = isRecord(item) ? item["id"] : undefined;
      const bytesBase64 = isRecord(item) ? item["bytesBase64"] : undefined;
      if (typeof id !== "string" || !IMAGE_ID_PATTERN.test(id) || typeof bytesBase64 !== "string") {
        invalidImages += 1;
        continue;
      }
      images.push({ id, bytesBase64 });
    }
  }
  bundle.images = images;

  // config 包没有会话：这里什么都不读，剩下的字段留空
  if (scope === "config") return { ok: true, bundle, invalidImages };

  const rawSessions = raw["sessions"];
  const rawMessages = raw["messages"];
  if (!Array.isArray(rawSessions) || !Array.isArray(rawMessages)) {
    return { ok: false, error: "这是一个 full 包，但里面没有 sessions 或 messages 列表。" };
  }

  bundle.sessions = rawSessions.filter(isRecord).map((session) => {
    const replyPolicy = asString(session["replyPolicy"]);
    return {
      id: asString(session["id"]),
      botName: asString(session["botName"]),
      title: typeof session["title"] === "string" ? session["title"] : null,
      createdAt: asNumber(session["createdAt"]),
      updatedAt: asNumber(session["updatedAt"]),
      participants: Array.isArray(session["participants"])
        ? session["participants"].filter((name): name is string => typeof name === "string")
        : [],
      // 认不出的策略值按缺省处理（导入端会落 all），不因为一个可选字段拒掉整个包
      ...(REPLY_POLICIES.has(replyPolicy)
        ? { replyPolicy: replyPolicy as NonNullable<ExportSession["replyPolicy"]> }
        : {}),
    };
  });

  bundle.messages = rawMessages.filter(isRecord).map((message) => {
    const role = asString(message["role"]);
    const parts = Array.isArray(message["parts"]) ? message["parts"].filter(isRecord) : [];
    const delegation = isRecord(message["delegation"]) ? message["delegation"] : null;
    // 缺省 / null / 坏形状一律当"不是委派"：老包没有这一项，手改坏的包也不该整包拒
    const byBotName =
      delegation !== null && typeof delegation["byBotName"] === "string"
        ? delegation["byBotName"]
        : "";
    return {
      id: asString(message["id"]),
      sessionId: asString(message["sessionId"]),
      role: ROLES.has(role) ? (role as ExportMessage["role"]) : "system",
      seq: asNumber(message["seq"]),
      authorBotName: typeof message["authorBotName"] === "string" ? message["authorBotName"] : null,
      createdAt: asNumber(message["createdAt"]),
      completedAt: asNumberOrNull(message["completedAt"]),
      parts: parts.map((part) => {
        const kind = asString(part["kind"]);
        return {
          kind: PART_KINDS.has(kind) ? (kind as ExportMessage["parts"][number]["kind"]) : "text",
          ordinal: asNumber(part["ordinal"]),
          content: asString(part["content"]),
          createdAt: asNumber(part["createdAt"]),
        };
      }),
      delegation:
        byBotName === ""
          ? null
          : { byBotName, reason: asString(delegation?.["reason"]) },
    };
  });

  /**
   * 任务（含内联的步骤与产物）。
   *
   * 整段可缺省：第 1 版格式的包本来就没有这一项，按"空"处理——
   * 不认识它的老导入端也照样能读（多出来的字段没人看），两边都不用升版本号。
   */
  bundle.taskRuns = Array.isArray(raw["taskRuns"])
    ? raw["taskRuns"].filter(isRecord).map((task) => {
        const status = asString(task["status"]);
        const rawSteps = Array.isArray(task["steps"]) ? task["steps"].filter(isRecord) : [];
        const rawArtifacts = Array.isArray(task["artifacts"]) ? task["artifacts"].filter(isRecord) : [];
        const steps: ExportTaskStep[] = rawSteps.map((step) => {
          const stepStatus = asString(step["status"]);
          return {
            seq: asNumber(step["seq"]),
            toolName: asString(step["toolName"]),
            label: asString(step["label"]),
            status: STEP_STATUSES.has(stepStatus) ? (stepStatus as ExportTaskStep["status"]) : "error",
            startedAt: asNumber(step["startedAt"]),
            finishedAt: asNumber(step["finishedAt"]),
            note: typeof step["note"] === "string" ? step["note"] : null,
          };
        });
        const artifacts: ExportTaskArtifact[] = rawArtifacts.map((artifact) => ({
          path: asString(artifact["path"]),
          bytes: asNumber(artifact["bytes"]),
          createdAt: asNumber(artifact["createdAt"]),
        }));
        return {
          sessionId: asString(task["sessionId"]),
          botName: typeof task["botName"] === "string" ? task["botName"] : null,
          command: asString(task["command"]),
          // 认不出的状态一律当"被中断"：既不能说它还在跑，也不能替它宣布成功
          status: TASK_STATUSES.has(status) ? (status as ExportTaskRun["status"]) : "interrupted",
          createdAt: asNumber(task["createdAt"]),
          startedAt: asNumberOrNull(task["startedAt"]),
          finishedAt: asNumberOrNull(task["finishedAt"]),
          exitCode: asNumberOrNull(task["exitCode"]),
          outputBytes: asNumber(task["outputBytes"]),
          steps,
          artifacts,
        };
      })
    : [];

  return { ok: true, bundle, invalidImages };
}

/**
 * 包 → 真正要写库的三张表。
 *
 * providerName 在这里换算成本机的网关 id：名字对不上就留 null（那个 Bot 用默认网关），
 * **不新建网关**——新建一个没有密钥的网关只会让对话在发出去时才失败，
 * 而导出包本来就不带密钥，用户必须自己去设置里填。
 */
export function toImportInput(
  bundle: ExportBundle,
  providers: { providers: ProviderConfig[] },
): ImportInput {
  const idByName = new Map<string, string>();
  for (const provider of providers.providers) {
    if (!idByName.has(provider.name)) idByName.set(provider.name, provider.id);
  }
  return {
    bots: bundle.bots.map((bot) => ({
      ...bot,
      providerId: bot.providerName === null ? null : (idByName.get(bot.providerName) ?? null),
    })),
    sessions: bundle.sessions ?? [],
    messages: bundle.messages ?? [],
    taskRuns: bundle.taskRuns ?? [],
  };
}
