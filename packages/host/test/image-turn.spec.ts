import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  auth,
  createSession,
  makeHost,
  scriptedProvider,
  textEvents,
  toolCallEvents,
  waitForEvent,
} from "./helpers.js";

/**
 * 一条完整的路：用户说"画一张" → 授意投喂 → 花钱审批 → 真的调网关 → 落 blob → 界面能取到。
 *
 * 这里**全部用假网关**（一张图是真钱）：要验的是接线，不是网关。断掉任何一环，
 * 这条都会红——这也正是它存在的唯一理由。
 */

/**
 * 一张 1×1 的 PNG 头（33 字节）。真图不必有：这条要验的是"网关回来 → 头部读宽高 → attachment 带上"，
 * 而工具只读 IHDR 里的两个数。宽高写成 1/1，好断言"没读错偏移"。
 */
const PNG = (() => {
  const head = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "latin1");
  head.writeUInt32BE(1, 16);
  head.writeUInt32BE(1, 20);
  head[24] = 8;
  head[25] = 6;
  return head;
})();
const API_KEY = ["sk", "test", "img", "4242"].join("-");

const approvalIdOf = (text: string): string => {
  const m = /"approvalId":"([^"]+)"/.exec(text);
  if (!m?.[1]) throw new Error("没找到 approvalId：" + text.slice(-400));
  return m[1];
};

describe("生图：从一句话到界面能显示的图", () => {
  it("投喂 → 审批（不给记住）→ 批准 → 调网关 → 落 blob → GET /v1/blobs/:id 取得到", async () => {
    const sent: Array<{ url: string; body: unknown }> = [];
    const provider = scriptedProvider([
      toolCallEvents("c-img", "generate_image", { prompt: "一只雪地里的橘猫" }),
      textEvents("画好了"),
    ]);
    const host = makeHost({
      provider,
      imageFetch: (async (input: string | URL | Request, init?: RequestInit) => {
        sent.push({ url: String(input), body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify({ created: 1, data: [{ b64_json: PNG.toString("base64") }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });

    // 生图配置：地址、模型、密钥。网关与对话那条完全无关
    const saved = await host.app.request("/v1/settings/image", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ baseURL: "https://gw.example.com/v1", model: "gpt-image-2.6-sunburst", size: "1k", apiKey: API_KEY }),
    });
    expect(saved.status).toBe(200);

    const events: string[] = [];
    host.bus.subscribe({ write: (c) => events.push(c), close: () => {} });
    const sessionId = await createSession(host.app);

    const pending = host.app.request("/v1/sessions/" + sessionId + "/messages", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "帮我画一张橘猫的图片", clientMessageId: "img-turn-1" }),
    });
    await waitForEvent(events, (s) => s.includes("event: approval.requested"));

    // 审批卡：说清是"生成图片"、说清要花钱、且**不提供记住**
    const listed = (await (await host.app.request("/v1/approvals", { headers: auth })).json()) as {
      approvals: Array<{ id: string; description: string; reason: string; grantScope: string | null }>;
    };
    const approval = listed.approvals[0];
    expect(approval?.description).toContain("生成图片");
    expect(approval?.reason).toContain("花钱");
    expect(approval?.grantScope).toBeNull();

    // 没批准之前一次网关请求都不该发出去
    expect(sent).toHaveLength(0);

    await host.app.request("/v1/approvals/" + approvalIdOf(events.join("")) + "/decide", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "once" }),
    });
    await pending;

    // 网关收到的形状
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://gw.example.com/v1/images/generations");
    expect(sent[0]?.body).toEqual({
      model: "gpt-image-2.6-sunburst",
      prompt: "一只雪地里的橘猫",
      n: 1,
      size: "1024x1024",
    });

    // 1) 数据目录里的 blob：id 就是内容的 sha256，界面靠 <img src="/v1/blobs/..."> 显示
    const id = createHash("sha256").update(PNG).digest("hex");
    const image = await host.app.request("/v1/blobs/" + id);
    expect(image.status).toBe(200);
    expect(Buffer.from(await image.arrayBuffer()).equals(PNG)).toBe(true);

    // 2) 工作区里的那一份：用户想把图拿走时找的是这里
    const generated = readdirSync(join(host.workspaceRoot, "generated"));
    expect(generated).toHaveLength(1);
    expect(generated[0]).toMatch(/^\d{8}-\d{6}-.+\.png$/);

    // 3) 这一步记成了 ok，且摘要里有这张图
    const all = events.join("");
    expect(all).toContain("event: tool.call.finished");
    expect(all).toContain('"status":"ok"');

    // 4) attachment 片段带上 PNG 头里的宽高：渲染器才能在图解码前把那一行留好
    const parts = host.messages.listBySession(sessionId).find((m) => m.role === "assistant")?.parts ?? [];
    const content = JSON.parse(parts.find((part) => part.kind === "attachment")?.content ?? "{}") as {
      width?: number;
      height?: number;
    };
    expect(content.width).toBe(1);
    expect(content.height).toBe(1);

    host.db.close();
  });

  it("没配生图时批准了也画不出来：把话说清楚，而不是静默成功", async () => {
    const events: string[] = [];
    const host = makeHost({
      provider: scriptedProvider([toolCallEvents("c-no", "generate_image", { prompt: "猫" }), textEvents("没画成")]),
    });
    host.bus.subscribe({ write: (c) => events.push(c), close: () => {} });
    const sessionId = await createSession(host.app);

    const pending = host.app.request("/v1/sessions/" + sessionId + "/messages", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "画一张猫", clientMessageId: "img-turn-2" }),
    });
    await waitForEvent(events, (s) => s.includes("event: approval.requested"));
    await host.app.request("/v1/approvals/" + approvalIdOf(events.join("")) + "/decide", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ decision: "once" }),
    });
    await pending;

    const all = events.join("");
    expect(all).toContain('"status":"error"');
    // 失败原因要能指到"去哪配"，而不是一句 "fetch failed"
    expect(all).toContain("设置 → 生图");
    host.db.close();
  });
});
