import { describe, expect, it } from "vitest";
import { DomainEvent as DomainEventSchema } from "@hibot/protocol";
import { parseDomainEvent } from "./event-parse.js";

/**
 * 手写校验器与协议 schema 的契约测试。
 *
 * 为什么非要有这一条：渲染器为了首屏体积不再 import protocol 的 zod（见 ./event-parse.ts），
 * 校验逻辑从此有两份。宿主那边 events.ts 加字段，packages/host 的测试照样绿，
 * 而渲染器会把新字段静默丢掉——用户看到的是"卡片少了半张"。
 *
 * 所以这里用协议**真**的 schema 造合法样本、做变异，逐个对照两份实现的判定：
 * - 合法样本：两边都得接受；
 * - 删掉必填字段：两边都得拒绝。
 * 这条测试红了，第一件事是去看 packages/protocol/src/events.ts 改了什么。
 */

type Frame = Record<string, unknown>;

/** 每个分支一份合法样本，字段按 events.ts 填满（含可空字段的 null 形态） */
const SAMPLES: Readonly<Record<string, Frame>> = {
  "message.created": {
    type: "message.created",
    seq: 7,
    at: 1_753_000_000_000,
    sessionId: "s1",
    message: {
      id: "m1",
      sessionId: "s1",
      role: "assistant",
      authorAgentId: "a1",
      createdAt: 1_753_000_000_000,
      parts: [{ id: "p1", kind: "text", content: "在" }],
    },
  },
  "message.part.delta": {
    type: "message.part.delta",
    seq: 8,
    at: 1_753_000_000_100,
    sessionId: "s1",
    messageId: "m1",
    partId: "p1",
    kind: "text",
    delta: "在吗",
  },
  "message.part.completed": {
    type: "message.part.completed",
    seq: 9,
    at: 1_753_000_000_200,
    sessionId: "s1",
    messageId: "m1",
    partId: "p2",
    kind: "tool_call",
  },
  "message.part.updated": {
    type: "message.part.updated",
    seq: 18,
    at: 1_753_000_001_100,
    sessionId: "s1",
    messageId: "m1",
    partId: "p1",
    kind: "compaction",
    content: '{"summary":"新摘要","foldedCount":2}',
  },
  "message.completed": {
    type: "message.completed",
    seq: 10,
    at: 1_753_000_000_300,
    sessionId: "s1",
    messageId: "m1",
    usage: { inputTokens: 128, outputTokens: 64, cachedTokens: 0 },
  },
  "tool.call.started": {
    type: "tool.call.started",
    seq: 11,
    at: 1_753_000_000_400,
    sessionId: "s1",
    messageId: "m1",
    partId: "p2",
    toolName: "run_command",
    argsPreview: "npm test",
  },
  "tool.call.finished": {
    type: "tool.call.finished",
    seq: 12,
    at: 1_753_000_000_500,
    sessionId: "s1",
    messageId: "m1",
    partId: "p2",
    toolName: "run_command",
    status: "ok",
    summary: "3 个测试通过",
    truncated: false,
  },
  "approval.requested": {
    type: "approval.requested",
    seq: 13,
    at: 1_753_000_000_600,
    sessionId: "s1",
    approvalId: "ap1",
    agentName: "小周",
    toolName: "run_command",
    description: "运行命令：rm -rf build",
    reason: "这条命令会递归删除",
    argsPreview: '{ "command": "rm -rf build" }',
    targetPath: null,
    impact: "删除 build 目录下的全部文件",
    highRisk: true,
    grantScope: null,
    expiresAt: 1_753_000_300_000,
  },
  "approval.resolved": {
    type: "approval.resolved",
    seq: 14,
    at: 1_753_000_000_700,
    sessionId: "s1",
    approvalId: "ap1",
    decision: "once",
  },
  "agent.typing": {
    type: "agent.typing",
    seq: 15,
    at: 1_753_000_000_800,
    sessionId: "s1",
    agentId: "a1",
    active: true,
  },
  "health.warning": {
    type: "health.warning",
    seq: 16,
    at: 1_753_000_000_900,
    code: "disk_low",
    message: "磁盘快满了",
  },
  error: {
    type: "error",
    seq: 17,
    at: 1_753_000_001_000,
    code: "rate_limited",
    message: "上游限流，稍后重试",
    retryable: true,
  },
};

/** 取样本里的对象字段（顺带把"样本表写错了"变成一条看得懂的失败） */
function frameOf(value: unknown, what: string): Frame {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(what + " 不是对象：样本表写错了");
  }
  return value as Frame;
}

/** 按路径删字段：逐层浅拷贝，样本本身不动（用例之间不能互相污染） */
function withoutPath(sample: Frame, path: readonly string[]): Frame {
  const copy: Frame = { ...sample };
  let cursor: Frame = copy;
  for (const key of path.slice(0, -1)) {
    const child = cursor[key];
    if (typeof child !== "object" || child === null || Array.isArray(child)) {
      throw new Error("样本里没有 " + path.join("."));
    }
    const cloned: Frame = { ...(child as Frame) };
    cursor[key] = cloned;
    cursor = cloned;
  }
  delete cursor[path.at(-1) ?? ""];
  return copy;
}

/**
 * 断言这一帧两边都拒。
 *
 * 先自证变异确实是坏的：如果协议自己都不拒绝它，"手写校验拒绝"就什么也证明不了。
 */
function expectRejected(candidate: unknown, what: string): void {
  expect(DomainEventSchema.safeParse(candidate).success, what + "：协议并不拒绝它，这不是有效的坏样本").toBe(false);
  expect(parseDomainEvent(candidate), what + "：这一帧应当被丢掉").toBeNull();
}

/**
 * 协议里每个分支的判别值 + 顶层字段名。
 *
 * 直接读 zod 的 discriminatedUnion（options[i].shape），而不是在这里手抄一份字段表：
 * 手抄的表会跟事件契约一起漂，那就白测了。zod 大版本升级导致这里取不到东西时，
 * 下面的 expect(declared.length).toBeGreaterThan(0) 会先把这条测试打红。
 */
function branches(): ReadonlyArray<{ type: string; fields: string[] }> {
  const options = DomainEventSchema.options as unknown as ReadonlyArray<{
    shape: Record<string, { value?: unknown }>;
  }>;
  return options.map((option) => {
    const discriminator = option.shape["type"]?.value;
    return {
      type: typeof discriminator === "string" ? discriminator : "",
      fields: Object.keys(option.shape),
    };
  });
}

describe("与协议契约对齐", () => {
  it("协议里每个事件分支都有样本，合法样本两边都接受", () => {
    const declared = branches();
    expect(declared.length, "取不到 discriminated union 的分支：zod 的内部结构变了，来改 branches()").toBeGreaterThan(0);
    // 双向比对：协议新增分支而这里没样本 → 红；这里有样本而协议已删分支 → 也红
    expect(declared.map((branch) => branch.type).toSorted()).toEqual(Object.keys(SAMPLES).toSorted());

    for (const [type, sample] of Object.entries(SAMPLES)) {
      expect(DomainEventSchema.safeParse(sample).success, "样本 " + type + " 本身不合协议").toBe(true);
      const parsed = parseDomainEvent(sample);
      expect(parsed, "手写校验拒绝了合法样本 " + type).not.toBeNull();
      // 判别值必须原样保留：下游 reducer 就是拿 type 做 switch 的
      expect(parsed?.type).toBe(type);
    }
  });

  it("每个分支的每个顶层字段：删掉之后两份实现的判定必须一致", () => {
    let mutations = 0;
    for (const branch of branches()) {
      const sample = SAMPLES[branch.type];
      if (sample === undefined) continue; // 上面那条已经拦下了，这里不重复报
      for (const field of branch.fields) {
        const mutated = withoutPath(sample, [field]);
        const zodAccepts = DomainEventSchema.safeParse(mutated).success;
        const manualAccepts = parseDomainEvent(mutated) !== null;
        expect(
          manualAccepts,
          branch.type + " 删掉 " + field + " 后：协议" + (zodAccepts ? "接受" : "拒绝") + "，手写校验却" + (manualAccepts ? "接受" : "拒绝"),
        ).toBe(zodAccepts);
        mutations += 1;
      }
    }
    // 防循环空转：11 个分支的顶层字段加起来远多于 40 个
    expect(mutations).toBeGreaterThanOrEqual(40);
  });

  it("嵌套的必填字段缺了也要丢：这几处最容易让 undefined 流进界面", () => {
    const nested: ReadonlyArray<{ type: string; path: readonly string[] }> = [
      { type: "message.created", path: ["message", "id"] },
      { type: "message.created", path: ["message", "sessionId"] },
      { type: "message.created", path: ["message", "role"] },
      { type: "message.created", path: ["message", "authorAgentId"] },
      { type: "message.created", path: ["message", "createdAt"] },
      { type: "message.created", path: ["message", "parts"] },
      { type: "message.completed", path: ["usage", "inputTokens"] },
      { type: "message.completed", path: ["usage", "outputTokens"] },
    ];
    for (const { type, path } of nested) {
      expectRejected(withoutPath(frameOf(SAMPLES[type], type), path), type + " 缺 " + path.join("."));
    }
  });

  it("片段里的坏数据也要丢：kind 不认识、content 不是字符串、delta 不是字符串", () => {
    const created = frameOf(SAMPLES["message.created"], "message.created");
    const message = frameOf(created["message"], "message.created.message");
    expectRejected(
      { ...created, message: { ...message, parts: [{ id: "p1", kind: "thinking", content: "嗯" }] } },
      "message.created 的 parts[0].kind",
    );
    expectRejected(
      { ...created, message: { ...message, parts: [{ id: "p1", kind: "text", content: 42 }] } },
      "message.created 的 parts[0].content",
    );
    const delta = frameOf(SAMPLES["message.part.delta"], "message.part.delta");
    expectRejected({ ...delta, kind: "thinking" }, "message.part.delta 的 kind");
    expectRejected({ ...delta, delta: 42 }, "message.part.delta 的 delta");
  });
});

/** 拿一条完整合法的 message.completed 当"改坏的底稿" */
function completedSample(): Frame {
  return frameOf(SAMPLES["message.completed"], "message.completed");
}

describe("坏输入", () => {
  it("非对象、null、空对象、seq 负数、seq 字符串一律丢", () => {
    expectRejected("message.completed", "字符串");
    expectRejected(null, "null");
    expectRejected([], "数组");
    expectRejected({}, "空对象");
    expectRejected({ ...completedSample(), seq: -1 }, "seq 是负数");
    expectRejected({ ...completedSample(), seq: "1" }, "seq 是字符串");
    expectRejected({ ...completedSample(), seq: 1.5 }, "seq 不是整数");
    expectRejected({ ...completedSample(), at: -1 }, "at 是负数");
  });

  it("不认识的事件类型丢掉；撞 Object.prototype 的 type 也不能被放过去", () => {
    expectRejected({ ...completedSample(), type: "message.rewound" }, "不认识的事件类型");
    expectRejected({ ...completedSample(), type: "constructor" }, "type 撞上 Object.prototype.constructor");
    expectRejected({ ...completedSample(), type: "toString" }, "type 撞上 Object.prototype.toString");
  });

  it("枚举值写错丢掉：审批结论、记住粒度", () => {
    expectRejected(
      { ...frameOf(SAMPLES["approval.resolved"], "approval.resolved"), decision: "maybe" },
      "approval.resolved 的 decision",
    );
    expectRejected(
      { ...frameOf(SAMPLES["approval.requested"], "approval.requested"), grantScope: "everything" },
      "approval.requested 的 grantScope",
    );
  });
});

describe("故意放行的地方（宁可多渲染，也不要丢整帧）", () => {
  it("可选字段缺席照发：usage.cachedTokens 少了不等于坏帧", () => {
    const withoutCached = withoutPath(frameOf(SAMPLES["message.completed"], "message.completed"), ["usage", "cachedTokens"]);
    expect(DomainEventSchema.safeParse(withoutCached).success).toBe(true);
    expect(parseDomainEvent(withoutCached)).not.toBeNull();
  });

  it("usage 为 null 照发：模型没回用量时宿主就是这么发的", () => {
    const nullUsage = { ...frameOf(SAMPLES["message.completed"], "message.completed"), usage: null };
    expect(DomainEventSchema.safeParse(nullUsage).success).toBe(true);
    expect(parseDomainEvent(nullUsage)).not.toBeNull();
  });

  it("超出长度上限的文案照发：协议里那些 max() 是宿主侧的文案护栏，不是结构契约", () => {
    const longDescription = {
      ...frameOf(SAMPLES["approval.requested"], "approval.requested"),
      description: "x".repeat(600),
    };
    // 协议确实不认（说明这条放行是刻意的，不是漏写）
    expect(DomainEventSchema.safeParse(longDescription).success).toBe(false);
    expect(parseDomainEvent(longDescription)).not.toBeNull();

    const longSummary = { ...frameOf(SAMPLES["tool.call.finished"], "tool.call.finished"), summary: "y".repeat(600) };
    expect(DomainEventSchema.safeParse(longSummary).success).toBe(false);
    expect(parseDomainEvent(longSummary)).not.toBeNull();
  });

  it("多余的未知字段忽略：新旧版本错位时不该整帧作废", () => {
    const extra = { ...frameOf(SAMPLES["error"], "error"), futureField: { nested: true } };
    expect(DomainEventSchema.safeParse(extra).success).toBe(true);
    expect(parseDomainEvent(extra)).not.toBeNull();
  });
});
