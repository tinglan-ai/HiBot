import { createMockProvider } from "@hibot/llm";
import { describe, expect, it } from "vitest";
import { auth, makeHost } from "./helpers.js";

type Host = ReturnType<typeof makeHost>;

interface AgentDto {
  id: string;
  name: string;
  persona: string;
}

async function createBot(host: Host, body: Record<string, unknown>): Promise<AgentDto> {
  const res = await host.app.request("/v1/agents", {
    method: "POST",
    headers: auth,
    body: JSON.stringify(body),
  });
  return ((await res.json()) as { agent: AgentDto }).agent;
}

const rewrite = async (host: Host, body: Record<string, unknown>): Promise<Response> =>
  await host.app.request("/v1/persona/rewrite", {
    method: "POST",
    headers: auth,
    body: JSON.stringify(body),
  });

describe("人格改写接口", () => {
  it("没配模型时返回 MODEL_NOT_CONFIGURED，让用户去设置，而不是假装能改", async () => {
    const host = makeHost({ provider: null });
    const res = await rewrite(host, { persona: "你是小林。", instruction: "更简洁一点" });
    expect(res.status).toBe(409);
    const problem = (await res.json()) as { code: string; detail: string };
    expect(problem.code).toBe("MODEL_NOT_CONFIGURED");
    expect(problem.detail).toContain("设置");
    host.db.close();
  });

  it("空要求 / 超长人格都是 400，不把请求送到模型", async () => {
    const host = makeHost();
    const empty = await rewrite(host, { persona: "你是小林。", instruction: "   " });
    expect(empty.status).toBe(400);
    const tooLong = await rewrite(host, { persona: "x".repeat(4001), instruction: "更简洁" });
    expect(tooLong.status).toBe(400);
    host.db.close();
  });

  it("成功时返回草稿人格，但 Bot 的人格一个字节都没动", async () => {
    const provider = createMockProvider(() => [
      { type: "text_delta", text: "## 你是谁\n你是小周，说话简洁。" },
      { type: "done", finishReason: "stop" },
    ]);
    const host = makeHost({ provider });
    const bot = await createBot(host, { name: "小周", persona: "## 你是谁\n你是小周，话很多。" });

    const res = await rewrite(host, {
      persona: "## 你是谁\n你是小周，话很多。",
      instruction: "说话简洁一点",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { persona: string };
    expect(body.persona).toBe("## 你是谁\n你是小周，说话简洁。");
    // 只是草稿：用户没点保存，库里的人格必须还是原文
    expect(host.agents.get(bot.id)?.persona).toBe("## 你是谁\n你是小周，话很多。");
    host.db.close();
  });

  it("模型报错转成 503，detail 截断到 200 字且抹掉密钥", async () => {
    const provider = createMockProvider(() => [
      {
        type: "error",
        code: "MODEL_UNAVAILABLE",
        message: `网关 500：Bearer sk-secret-123456 ${"很长的错误".repeat(60)}`,
        retryable: true,
      },
      { type: "done", finishReason: null },
    ]);
    const host = makeHost({ provider });
    const res = await rewrite(host, { persona: "你是小林。", instruction: "更简洁" });
    expect(res.status).toBe(503);
    const problem = (await res.json()) as { code: string; detail: string };
    expect(problem.code).toBe("MODEL_UNAVAILABLE");
    expect(problem.detail).not.toContain("sk-secret-123456");
    // "模型没能改写人格：" 前缀 9 字，加上截断后的 200 字
    expect(problem.detail.length).toBeLessThanOrEqual(209);
    host.db.close();
  });
});
