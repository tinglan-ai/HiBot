import { describe, expect, it } from "vitest";
import type { LlmEvent, LlmProvider } from "@hibot/llm";
import { auth, makeHost, toolCallEvents } from "./helpers.js";

/**
 * 群聊里同一条危险命令只问一次。
 *
 * 旧表现：两只 Bot 各跑一个回合、都要删同一个文件时会挂两张卡，用户得点两次允许。
 * 第二次没有任何新信息，纯噪声——而且很容易被"快点过去"点成误批。
 *
 * 这条用例盯的是**接线的结果**，不是判定函数（判定在 approval-merge.spec.ts 里逐条测过）：
 * 真的用群聊并行跑出两条审批 → 用户只决定一条 → 另一条必须按同一结论落定。
 */

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface ParsedEvent {
  type: string;
  approvalId?: string;
  sessionId?: string;
}

function capture(bus: ReturnType<typeof makeHost>["bus"]): ParsedEvent[] {
  const events: ParsedEvent[] = [];
  bus.subscribe({
    write: (chunk) => {
      for (const line of chunk.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        events.push(JSON.parse(line.slice("data: ".length)) as ParsedEvent);
      }
    },
    close: () => {},
  });
  return events;
}

async function until(check: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(10);
  }
  throw new Error(`等待超时：${what}`);
}

async function createAgent(
  app: ReturnType<typeof makeHost>["app"],
  name: string,
): Promise<string> {
  const res = await app.request("/v1/agents", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ name, persona: `你是${name}，说话直接。` }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { agent: { id: string } }).agent.id;
}

async function createGroup(
  app: ReturnType<typeof makeHost>["app"],
  agentId: string,
  participantIds: string[],
): Promise<string> {
  const res = await app.request("/v1/sessions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ agentId, participantIds, title: "合并群" }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { session: { id: string } }).session.id;
}

describe("群聊审批合并", () => {
  it("两只 Bot 要删同一个文件：用户点一次拒绝，另一条同指纹审批跟着落定", async () => {
    // 按系统提示里的身份区分是谁在请求：两只 Bot 各自要删同一个文件
    // 每只 Bot 只在**第一轮**要删文件；被拒之后的第二轮要正常收尾。
    // 不这么做的话，模型被拒后会再调一次同一个工具——那是真实产品行为，但会让这条用例
    // 变成无限弹审批，测不到"只问一次"这件事。
    const rounds = new Map<string, number>();
    const provider: LlmProvider = {
      id: "both-delete",
      async *chat(request) {
        const system = request.messages.find((m) => m.role === "system")?.content ?? "";
        // 群聊的系统提示里两只 Bot 的名字都会出现（参与者名单），按 includes("小蓝") 判身份
        // 会把两只都判成同一只、共享轮次计数——第一只调工具、第二只直接收尾，看起来像"只挂了一条审批"。
        const name = system.includes("你叫「小蓝」") ? "小蓝" : "小周";
        const round = (rounds.get(name) ?? 0) + 1;
        rounds.set(name, round);
        if (round === 1) {
          const events: LlmEvent[] = toolCallEvents(`call-${name}`, "delete_path", {
            path: "keep.txt",
            recursive: false,
          });
          for (const event of events) yield event;
          return;
        }
        yield { type: "text_delta", text: "好，那我不删了。" };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const { app, bus, approvals, db } = makeHost({ provider });
    const primary = await createAgent(app, "小蓝");
    const zhou = await createAgent(app, "小周");
    const group = await createGroup(app, primary, [zhou]);
    const events = capture(bus);

    const started = app.request(`/v1/sessions/${group}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "把 keep.txt 删掉", clientMessageId: "merge-1" }),
    });

    try {
      await until(
        () => events.filter((e) => e.type === "approval.requested").length >= 2,
        "两条审批都挂起",
        12_000,
      );
    } catch (error) {
      // 挂不上时把收到的事件类型打出来：不然只能看到"超时"，无从判断卡在哪一步
      throw new Error(`${String(error)}｜收到的事件：${events.map((e) => e.type).join(",")}`, {
        cause: error,
      });
    }

    const ids = events
      .filter((e) => e.type === "approval.requested")
      .map((e) => e.approvalId)
      .filter((id): id is string => typeof id === "string");
    expect(ids).toHaveLength(2);

    const [firstId, secondId] = ids as [string, string];
    const first = approvals.get(firstId);
    const second = approvals.get(secondId);
    // 前提成立才谈得上合并：同一会话、同一个指纹、都还挂着
    expect(first?.sessionId).toBe(group);
    expect(second?.sessionId).toBe(group);
    expect(first?.fingerprint).toBe(second?.fingerprint);
    expect(first?.status).toBe("pending");
    expect(second?.status).toBe("pending");

    // 用户只点了一次"拒绝"
    const decide = await app.request(`/v1/approvals/${firstId}/decide`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "deny" }),
    });
    expect(decide.status).toBe(200);
    expect(approvals.get(firstId)?.status).toBe("denied");

    // 关键断言：没有第二次点击，另一条也按同一结论落定
    expect(approvals.get(secondId)?.status).toBe("denied");

    // 回合结束是"接口之外异步发生"的事：等它，但别无限等——挂住时要能看出是这一步
    const settled = await Promise.race([
      // app.request 的返回类型是 Promise<Response> | Response（Hono 允许同步返回）
      Promise.resolve(started).then(() => "done" as const),
      sleep(10_000).then(() => "timeout" as const),
    ]);
    expect(settled).toBe("done");
    db.close();
  }, 40_000);
});
