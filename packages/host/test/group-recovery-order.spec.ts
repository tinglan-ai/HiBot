import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { LlmProvider } from "@hibot/llm";
import { auth, makeHost } from "./helpers.js";

/**
 * 重启恢复的两处叠加风险。
 *
 * 1. 断点续跑与回合计划是两条独立的恢复路径。断点续跑把某只 Bot 的回合跑完之后，
 *    计划里却仍然记着它"没回"——下一次启动 recoverTurnPlans 会把同一只 Bot
 *    在同一轮里再跑一遍：用户看到重复发言，模型调用也是真金白银。
 * 2. 内联重试不落回合计划。重试中途进程被杀，剩下的参与者永远补不上。
 */

interface MessageDto {
  id: string;
  role: "user" | "assistant" | "system";
  authorAgentId: string | null;
  parts: Array<{ kind: string; content: string }>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 轮询到条件成立；恢复是"接口之外异步发生"的事，没有 Promise 可等。 */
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

async function createGroup(
  app: ReturnType<typeof makeHost>["app"],
  agentId: string,
  participantIds: string[],
): Promise<string> {
  const res = await app.request("/v1/sessions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ agentId, participantIds, title: "恢复群" }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { session: { id: string } }).session.id;
}

async function listMessages(
  app: ReturnType<typeof makeHost>["app"],
  sessionId: string,
): Promise<MessageDto[]> {
  const res = await app.request(`/v1/sessions/${sessionId}/messages`, { headers: auth });
  expect(res.status).toBe(200);
  return ((await res.json()) as { messages: MessageDto[] }).messages;
}

/** 造一个"已经存在、删掉就能看出来"的文件 */
function makeVictim(): { workspaceRoot: string; target: string } {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "hibot-groupfix-"));
  const target = join(workspaceRoot, "待删.txt");
  writeFileSync(target, "这段内容必须活到用户点头为止", "utf8");
  return { workspaceRoot, target };
}

describe("断点续跑与回合计划不叠加", () => {
  it("断点续跑完 A 之后，下一次重启不再把 A 重跑一遍", async () => {
    const { workspaceRoot, target } = makeVictim();
    const first = makeHost({ workspaceRoot });
    const a = await createAgent(first.app, "小蓝");
    const b = await createAgent(first.app, "小周");
    const group = await createGroup(first.app, a, [b]);

    // 手工还原"进程死在群聊回合中间"的现场：
    // A 的审批已经批准、断点还在；B 那一轮还没开始；计划里两个人都没完成。
    const userMessage = first.messages.append({ sessionId: group, role: "user", clientMessageId: "g-1" }).message;
    first.messages.appendPart({ messageId: userMessage.id, kind: "text", content: "把那个文件删了" });
    const assistant = first.messages.append({ sessionId: group, role: "assistant", authorAgentId: a }).message;
    const toolPart = first.messages.appendPart({
      messageId: assistant.id,
      kind: "tool_call",
      content: JSON.stringify({ toolName: "delete_path", argsPreview: target, status: "running" }),
    });
    const approval = first.approvals.create({
      sessionId: group,
      agentId: a,
      toolName: "delete_path",
      description: `delete_path：${target}`,
      reason: "delete_path 会删掉东西，需要你确认",
      argsPreview: target,
      argsRaw: JSON.stringify({ path: target, recursive: false }),
      fingerprint: "fp-group-crash",
      grantScope: null,
      ttlMs: 60 * 60 * 1000,
    });
    expect(first.approvals.decide(approval.id, "once")?.status).toBe("approved_once");
    first.journal.create({
      sessionId: group,
      agentId: a,
      messageId: assistant.id,
      toolPartId: toolPart.id,
      approvalId: approval.id,
      toolCallId: "call-group-crash",
      toolName: "delete_path",
      arguments: JSON.stringify({ path: target, recursive: false }),
      pendingCalls: [],
      chatMessages: [{ role: "user", content: "把那个文件删了" }],
      remainingRounds: 1,
      userText: "把那个文件删了",
      requestedTools: [],
      authorName: "小蓝",
      participants: [
        { id: a, name: "小蓝" },
        { id: b, name: "小周" },
      ],
    });
    const plan = first.turnPlans.create({
      sessionId: group,
      userMessageId: userMessage.id,
      responderIds: [a, b],
    });

    // ---- 重启 #1：断点先续跑 A，计划恢复发现会话忙就不抢（保留到下次启动） ----
    // 断点里的上下文没有系统提示（真实崩溃现场里是有的），所以这里不靠名字认人，
    // 只用"这条回复落在哪个 authorAgentId 上"判断是谁在答。
    const secondCalls: number[] = [];
    const secondProvider: LlmProvider = {
      id: "second",
      async *chat() {
        secondCalls.push(1);
        yield { type: "text_delta", text: "A-RESUMED" };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const second = makeHost({ db: first.db, workspaceRoot, provider: secondProvider });
    await until(() => !existsSync(target), "断点续跑把工具执行掉");
    await until(
      () =>
        second.messages
          .listBySession(group)
          .some((m) => m.authorAgentId === a && m.parts.some((p) => p.content.includes("A-RESUMED"))),
      "A 的回复写完",
    );
    /**
     * 重启 #1 跑两趟：断点续跑 A，然后补跑 B。
     *
     * 以前 B 要等用户再重启一次（计划恢复发现会话被续跑占住就留到"下次启动"，
     * 而界面上的"正在输入"早已灭掉、一句解释都没有）。现在断点一收尾就把计划补上。
     * A 依然只答一次——这才是这条用例真正守的东西。
     */
    expect(secondCalls, "重启 #1 跑 A 的续跑与 B 的补跑").toHaveLength(2);
    expect(second.journal.listBySession(group), "断点已消费").toHaveLength(0);
    // 关键：断点已经把 A 答完了，计划必须认这笔账，否则会把 A 再跑一遍
    expect(second.turnPlans.get(plan.id)?.completedIds, "A 已经答完，计划要认账").toContain(a);
    expect(second.turnPlans.get(plan.id)?.status, "B 也在同一次启动里补完").toBe("done");
    const afterFirst = second.messages
      .listBySession(group)
      .filter((m) => m.authorAgentId === a && m.parts.some((p) => p.content.includes("A-RESUMED")));
    expect(afterFirst, "A 在这一轮里只有一条回复").toHaveLength(1);

    // ---- 重启 #2：计划已经 done，谁都不该再被跑一遍 ----
    const thirdCalls: string[] = [];
    const thirdProvider: LlmProvider = {
      id: "third",
      async *chat(request) {
        // 计划恢复走 runAssistantTurn，系统提示里有身份，这里可以按名字认人
        thirdCalls.push(isAgent(systemOf(request), "小蓝") ? "小蓝" : "小周");
        yield { type: "text_delta", text: "B-RECOVERED" };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const third = makeHost({ db: first.db, workspaceRoot, provider: thirdProvider });
    // 给"多跑一趟"一点时间暴露出来：不然"重复补跑"可能还没发生就断言完了
    await sleep(120);
    expect(thirdCalls, "第二次重启谁都不该再跑（计划已 done）").toEqual([]);
    // 同一只 Bot 在这一轮里只有一条回复（走 HTTP 接口再看一遍：用户看到的就是这份数据）
    const shown = await listMessages(third.app, group);
    const aReplies = shown.filter((m) => m.role === "assistant" && m.authorAgentId === a);
    expect(aReplies, "A 在这一轮里只该有一条回复").toHaveLength(1);
    // 群里每条回复各归各家：用户消息一条、A 一条、B 一条
    expect(shown.map((m) => m.authorAgentId)).toEqual([null, a, b]);
    third.db.close();
  });
});