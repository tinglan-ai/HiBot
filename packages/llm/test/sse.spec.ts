import { describe, expect, it } from "vitest";
import { parseSse } from "../src/sse.js";

function streamOf(parts: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const p of parts) controller.enqueue(enc.encode(p));
      controller.close();
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>) {
  const frames = [];
  for await (const f of parseSse(stream)) frames.push(f);
  return frames;
}

describe("SSE 解析", () => {
  it("解析基本帧", async () => {
    const frames = await collect(streamOf(['data: {"a":1}\n\ndata: {"b":2}\n\n']));
    expect(frames).toHaveLength(2);
    expect(frames[0]?.data).toBe('{"a":1}');
  });

  it("跨分片的一帧能正确拼起来（真实网络的分片场景）", async () => {
    const frames = await collect(streamOf(["data: {\"hel", 'lo\":1}\n', "\n"]));
    expect(frames).toHaveLength(1);
    expect(frames[0]?.data).toBe('{"hello":1}');
  });

  it("忽略注释行（心跳）", async () => {
    const frames = await collect(streamOf([": ping\n\n", 'data: {"x":1}\n\n']));
    expect(frames).toHaveLength(1);
    expect(frames[0]?.data).toBe('{"x":1}');
  });

  it("支持 event 与 id 字段", async () => {
    const frames = await collect(streamOf(['id: 7\nevent: delta\ndata: {"x":1}\n\n']));
    expect(frames[0]).toMatchObject({ id: "7", event: "delta", data: '{"x":1}' });
  });

  it("兼容 CRLF 换行", async () => {
    const frames = await collect(streamOf(['data: {"x":1}\r\n\r\n']));
    expect(frames[0]?.data).toBe('{"x":1}');
  });

  it("末尾缺空行也能取到", async () => {
    const frames = await collect(streamOf(['data: {"x":1}']));
    expect(frames[0]?.data).toBe('{"x":1}');
  });
});
