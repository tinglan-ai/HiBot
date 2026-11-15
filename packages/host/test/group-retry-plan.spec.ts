import { describe, expect, it } from "vitest";
import type { LlmProvider } from "@hibot/llm";
import { auth, makeHost } from "./helpers.js";

/**
 * 群聊重试也要落回合计划。
 *
 * 重试没有"新"用户消息，但它确实指向一条已存在的用户消息。不落计划的话，
 * 重试跑到一半进程被杀，剩下的参与者永远轮不到——用户只看到半场回复，
 * 而且没有任何东西提醒他还有人没说话。
 */

interface MessageDto {
  id: string;
  role: "user" | "assistant" | "system";
  authorAgentId: string | null;
  parts: Array<{ kind: string; content: string }>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(10);
  }
  throw new Error(`等待超时：${what}`);
}

function systemOf(request: { messages: Array<{ role: string; content: string }> }): string {
  return request.messages.find((m) => m.role === "system")?.content ?? "";
}

const isAgent = (system: string, name: string): boolean => system.includes(`你叫「${name}」`);

async function createAgent(app: ReturnType<typeof makeHost>["app"], name: string): Promise<string> {
  const res = await app.request("/v1/agents", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ name, persona: `你是${name}，说话直接。` }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { agent: { id: string } }).agent.id;
}

async function listMessages(
  app: ReturnType<typeof makeHost>["app"],
  sessionId: string,
): Promise<MessageDto[]> {
  const res = await app.request(`/v1/sessions/${sessionId}/messages`, { headers: auth });
  expect(res.status).toBe(200);
  return ((await res.json()) as { messages: MessageDto[] }).messages;
}

const textOf = (m: MessageDto): string =>
  m.parts.filter((p) => p.kind === "text").map((p) => p.content).join("");

describe("群聊重试落回合计划", () => {
  it("重试也创建计划；重试中途进程被杀，重启补上没轮到的参与者", async () => {
    // 第一次发消息整轮失败（网关 500），留下一条用户消息 + 两条未完成的助手消息
    let down = true;
    const hang = new Promise<void>(() => {});
    const firstProvider: LlmProvider = {
      id: "first",
      async *chat(request) {
        if (down) throw new Error("模拟网关 500");
        // 重试开始后：主 Bot 正常答完，小周那一趟永远挂着（模拟进程被杀）
        if (isAgent(systemOf(request), "小蓝")) {
          yield { type: "text_delta", text: "小蓝答完了" };
          yield { type: "done", finishReason: "stop" };
          return;
        }
        await hang;
        yield { type: "done", finishReason: "stop" };
      },
    };
    const first = makeHost({ provider: firstProvider });
    const primary = await createAgent(first.app, "小蓝");
    const zhou = await createAgent(first.app, "小周");
    const created = await first.app.request("/v1/sessions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ agentId: primary, participantIds: [zhou], title: "重试群" }),
    });
    expect(created.status).toBe(201);
    const group = ((await created.json()) as { session: { id: string } }).session.id;

    const failed = await first.app.request(`/v1/sessions/${group}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "群里重来一次", clientMessageId: "retry-plan-1" }),
    });
    expect(failed.status).toBe(500);
    const user = (await listMessages(first.app, group)).find((m) => m.role === "user");
    expect(user).toBeDefined();

    // 第一次整轮失败留下的计划必须是 failed，不能留在 running 里被下次启动偷偷补跑
    expect(first.turnPlans.listRunning()).toHaveLength(0);

    down = false;
    void Promise.resolve(
      first.app.request(`/v1/sessions/${group}/messages/${user?.id ?? ""}/retry`, {
        method: "POST",
        headers: auth,
      }),
    ).catch(() => {});

    // 关键断言：重试路径也要落计划（旧实现在这里拿到的是空数组）
    await until(() => first.turnPlans.listRunning().length === 1, "重试落下了回合计划");
    const plan = first.turnPlans.listRunning()[0];
    expect(plan?.userMessageId, "计划指向被重试的那条用户消息").toBe(user?.id);
    expect(new Set(plan?.responderIds ?? [])).toEqual(new Set([primary, zhou]));
    // 主 Bot 跑完并记了账，小周那一趟还挂着（进程即将"被杀"）
    await until(() => first.turnPlans.listRunning()[0]?.completedIds.includes(primary) === true, "主 Bot 完成");
    expect(first.turnPlans.listRunning()[0]?.completedIds).toEqual([primary]);

    // ---- 进程重启：新 app 读同一个库，挂起的那一趟消失 ----
    const recovered: string[] = [];
    const secondProvider: LlmProvider = {
      id: "second",
      async *chat(request) {
        recovered.push(isAgent(systemOf(request), "小周") ? "小周" : "小蓝");
        yield { type: "text_delta", text: "小周补上了" };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const second = makeHost({ db: first.db, provider: secondProvider });
    await until(
      () =>
        second.messages
          .listBySession(group)
          .some((m) => m.authorAgentId === zhou && textOf(m).includes("小周补上了")),
      "小周被补跑",
    );
    expect(recovered, "只补小周：主 Bot 已经答完了").toEqual(["小周"]);
    // 用户消息没有被恢复流程再落一遍
    expect(second.messages.listBySession(group).filter((m) => m.role === "user")).toHaveLength(1);
    // 计划收尾
    expect(second.turnPlans.get(plan?.id ?? "")?.status).toBe("done");
    second.db.close();
  });
});
