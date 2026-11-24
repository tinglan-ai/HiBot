import type { LlmEvent } from "@hibot/llm";
import { describe, expect, it } from "vitest";
import { auth, createSession, makeHost, scriptedProvider, textEvents } from "./helpers.js";

/**
 * 工具轮里的"旁白"不是回答。
 *
 * 真机抓到的原话是「I'll read the file first.」：它被当成正文落库，最终回答就变成
 * 「I'll read the file first.counter.txt 原来是 41…」——中英混排、语义断裂。
 * 这里守两条线：
 * ① 同一轮里既有文字又有工具调用：那段文字落进 reasoning 片段（界面上是「思考过程」）；
 * ② 只有文字、没有工具调用的一轮**不能**被顺手归进思考，那就是回答。
 */

/** 一轮"先说话、再发起工具调用"：真机就是这个顺序（text_delta 在 tool_call_start 之前） */
function narrationThenListDir(narration: string): LlmEvent[] {
  return [
    { type: "text_delta", text: narration },
    { type: "tool_call_start", index: 0, id: "call-narration", name: "list_dir" },
    { type: "tool_call_delta", index: 0, argumentsDelta: JSON.stringify({ path: "." }) },
    { type: "tool_call_end", index: 0 },
    { type: "done", finishReason: "tool_calls" },
  ];
}

/** 这一轮助手消息的片段（按落库顺序） */
function assistantParts(host: ReturnType<typeof makeHost>, sessionId: string) {
  return host.messages.listBySession(sessionId).find((m) => m.role === "assistant")?.parts ?? [];
}

describe("工具轮的旁白", () => {
  it("先说话再调工具：那句话归到 reasoning，正文只剩工具跑完后的回答", async () => {
    const provider = scriptedProvider([
      narrationThenListDir("I'll read the file first."),
      textEvents("counter.txt 原来是 41"),
    ]);
    const host = makeHost({ provider });
    const frames: string[] = [];
    host.bus.subscribe({ write: (chunk) => frames.push(chunk), close: () => {} });
    const sessionId = await createSession(host.app);

    const sent = await host.app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "看看 counter.txt", clientMessageId: "narration-1" }),
    });
    expect(sent.status).toBe(200);

    const parts = assistantParts(host, sessionId);
    const reasoning = parts
      .filter((part) => part.kind === "reasoning")
      .map((part) => part.content)
      .join("");
    const text = parts
      .filter((part) => part.kind === "text")
      .map((part) => part.content)
      .join("");

    // 旁白在"思考过程"里：展开还看得见，但它不是回答
    expect(reasoning).toContain("I'll read the file first.");
    // 正文里一个字都不能剩下（旧的落库方式会把两句直接拼在一起）
    expect(text).toBe("counter.txt 原来是 41");

    // 界面也要当场知道：这段文字定稿成 reasoning 了（不然得切走再切回来才看到干净的正文），
    // 而且必须在 message.completed 之前到——那条一到，用户就以为这条回复结束了
    const all = frames.join("");
    const moved = all.split("\n").filter((line) => line.includes('"type":"message.part.completed"'));
    expect(moved).toHaveLength(1);
    expect(moved[0]).toContain('"kind":"reasoning"');
    expect(all.indexOf('"type":"message.part.completed"')).toBeLessThan(
      all.indexOf('"type":"message.completed"'),
    );
    host.db.close();
  });

  it("只说话不调工具的一轮仍是正文（不能把正常回答也归进思考）", async () => {
    const provider = scriptedProvider([textEvents("counter.txt 原来是 41。")]);
    const host = makeHost({ provider });
    const sessionId = await createSession(host.app);

    const sent = await host.app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "看看 counter.txt", clientMessageId: "narration-2" }),
    });
    expect(sent.status).toBe(200);

    const parts = assistantParts(host, sessionId);
    expect(parts.filter((part) => part.kind === "text").map((part) => part.content).join("")).toBe(
      "counter.txt 原来是 41。",
    );
    // 没有工具调用 → 一个 reasoning 片段都不该冒出来
    expect(parts.some((part) => part.kind === "reasoning")).toBe(false);
    host.db.close();
  });
});
