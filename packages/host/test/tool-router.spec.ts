import { describe, expect, it } from "vitest";
import { createMockProvider, type ChatRequest } from "@hibot/llm";
import { auth, createSession, makeHost, textEvents, toolCallEvents } from "./helpers.js";

/** 某一轮请求里模型实际拿到的工具名 */
function offered(request: ChatRequest | undefined): string[] {
  return (request?.tools ?? []).map((tool) => tool.function.name);
}

async function say(
  app: ReturnType<typeof makeHost>["app"],
  sessionId: string,
  text: string,
): Promise<void> {
  await app.request(`/v1/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ text, clientMessageId: `m-${Math.random()}` }),
  });
}

/**
 * 按需投喂（《10-架构/04》§2.15）的端到端证据。
 *
 * tools 包里测的是 selectTools 的规则表；这里测的是"规则真的接到了 provider 请求上"——
 * 中间漏一次接线，单测全绿、真实模型仍然一次看到 10 个工具。
 */
describe("工具按需投喂", () => {
  it("闲聊只给探索类工具，不把写和执行硬塞给模型", async () => {
    const requests: ChatRequest[] = [];
    const provider = createMockProvider((request) => {
      requests.push(request);
      return textEvents("在的");
    });
    const { app, db } = makeHost({ provider });
    const sessionId = await createSession(app);

    await say(app, sessionId, "你好呀，在吗");

    const tools = offered(requests[0]);
    expect(tools).toContain("read_file");
    expect(tools).toContain("search_files");
    expect(tools).toContain("request_tools");
    expect(tools).not.toContain("run_command");
    expect(tools).not.toContain("write_file");
    db.close();
  });

  it("写文件任务会把写类工具投喂出来", async () => {
    const requests: ChatRequest[] = [];
    const provider = createMockProvider((request) => {
      requests.push(request);
      return textEvents("好");
    });
    const { app, db } = makeHost({ provider });
    const sessionId = await createSession(app);

    await say(app, sessionId, "帮我把 notes.md 改成三行");

    const tools = offered(requests[0]);
    expect(tools).toContain("write_file");
    expect(tools).toContain("edit_file");
    db.close();
  });

  it("request_tools 申请过之后，下一轮真的能看到，且回执说清楚了", async () => {
    const requests: ChatRequest[] = [];
    const provider = createMockProvider((request) => {
      requests.push(request);
      if (requests.length === 1) {
        return toolCallEvents("rq-1", "request_tools", {
          tools: ["run_command"],
          reason: "需要先看 git 状态",
        });
      }
      return textEvents("看到了");
    });
    const { app, db } = makeHost({ provider });
    const sessionId = await createSession(app);

    await say(app, sessionId, "你好");

    // 第一轮没有命令工具，模型按提示申请
    expect(offered(requests[0])).not.toContain("run_command");
    // 第二轮必须真的有——否则"申请"只是回了句话
    expect(offered(requests[1])).toContain("run_command");

    const toolReply = requests[1]?.messages.find((m) => m.role === "tool");
    expect(toolReply?.content).toContain("下一轮可以用");
    expect(toolReply?.content).toContain("run_command");
    db.close();
  });

  it("申请越权的工具不给，回执说清楚是档位不够", async () => {
    const requests: ChatRequest[] = [];
    const provider = createMockProvider((request) => {
      requests.push(request);
      if (requests.length === 1) {
        return toolCallEvents("rq-2", "request_tools", {
          tools: ["write_file"],
          reason: "想改个文件",
        });
      }
      return textEvents("好吧");
    });
    const { app, db } = makeHost({ provider, tier: "readonly" });
    const sessionId = await createSession(app);

    await say(app, sessionId, "你好");

    expect(offered(requests[0])).not.toContain("write_file");
    // 申请了也不该出现：档位是只读，出现就等于给模型一个注定被拒的按钮
    expect(offered(requests[1])).not.toContain("write_file");

    const toolReply = requests[1]?.messages.find((m) => m.role === "tool");
    expect(toolReply?.content).toContain("权限档位");
    expect(toolReply?.content).toContain("write_file");
    db.close();
  });

  it("系统提示告诉模型缺了哪些工具、怎么要", async () => {
    const requests: ChatRequest[] = [];
    const provider = createMockProvider((request) => {
      requests.push(request);
      return textEvents("在的");
    });
    const { app, db } = makeHost({ provider });
    const sessionId = await createSession(app);

    await say(app, sessionId, "你好呀");

    const system = requests[0]?.messages.find((m) => m.role === "system");
    expect(system?.content).toContain("request_tools");
    expect(system?.content).toContain("run_command");
    db.close();
  });
});
