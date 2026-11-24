import { describe, expect, it } from "vitest";
import { auth, createSession, makeHost, scriptedProvider, textEvents } from "./helpers.js";

/**
 * 被最大长度掐断的回复要在事件里说出来（finish_reason=length）。
 *
 * 内容本身看不出区别：截断的回复和"答完了"长得一模一样，用户会以为它说完了。
 * 宿主只负责把这件事带进 message.completed；怎么显示是渲染器的事。
 */

/** 从 SSE 帧里取出 message.completed 的 data 体 */
function completedPayloads(frames: string): Array<Record<string, unknown>> {
  return frames
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line.includes('"type":"message.completed"'))
    .map((line) => JSON.parse(line.slice("data: ".length)) as Record<string, unknown>);
}

describe("finish_reason=length", () => {
  it("被长度掐断：message.completed 带 truncated=true", async () => {
    const provider = scriptedProvider([
      [
        { type: "text_delta", text: "counter.txt 原来是" },
        { type: "usage", inputTokens: 10, outputTokens: 8 },
        { type: "done", finishReason: "length" },
      ],
    ]);
    const host = makeHost({ provider });
    const frames: string[] = [];
    host.bus.subscribe({ write: (chunk) => frames.push(chunk), close: () => {} });
    const sessionId = await createSession(host.app);

    const sent = await host.app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "counter.txt 里是什么", clientMessageId: "trunc-1" }),
    });
    expect(sent.status).toBe(200);

    const completed = completedPayloads(frames.join(""));
    expect(completed).toHaveLength(1);
    expect(completed[0]?.["truncated"]).toBe(true);
    host.db.close();
  });

  it("正常结束（stop）：completed 里没有 truncated 这个字段", async () => {
    const provider = scriptedProvider([textEvents("答完了")]);
    const host = makeHost({ provider });
    const frames: string[] = [];
    host.bus.subscribe({ write: (chunk) => frames.push(chunk), close: () => {} });
    const sessionId = await createSession(host.app);

    const sent = await host.app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "你好", clientMessageId: "trunc-2" }),
    });
    expect(sent.status).toBe(200);

    const completed = completedPayloads(frames.join(""));
    expect(completed).toHaveLength(1);
    // 可选字段：正常结束就整条不出现，界面按"缺省即 false"处理
    expect(Object.hasOwn(completed[0] ?? {}, "truncated")).toBe(false);
    host.db.close();
  });
});
