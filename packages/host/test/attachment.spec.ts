import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { auth, createSession, makeHost, scriptedProvider, textEvents, toolCallEvents } from "./helpers.js";

/**
 * 工具结果里的图要以 attachment 片段的形式进对话（渲染顺序 = 片段顺序）。
 *
 * 真生图工具在另一个分支上，这里用 run_command 扮演它：它把工具结果原样吐出来，
 * 于是"结果里带 imageUrl"这条判定走的是和真工具完全一样的路径。
 * 判定只认结构化字段（能解析成 JSON 且 imageUrl 以 /v1/blobs/ 开头），
 * 解析不出、没有这个字段、给的是外链，都**什么都不加**——不猜。
 */

/** 内容寻址的 blob 路径（64 位 sha256 的形状） */
const BLOB = `/v1/blobs/${"a".repeat(64)}`;

/** 让 run_command 原样吐出一段 JSON。base64 传参：引号与反斜杠都不用跟 shell 打架。 */
function echoCommand(payload: string): string {
  const encoded = Buffer.from(payload, "utf8").toString("base64");
  return `node -e "process.stdout.write(Buffer.from('${encoded}','base64').toString())"`;
}

function assistantParts(host: ReturnType<typeof makeHost>, sessionId: string) {
  return host.messages.listBySession(sessionId).find((m) => m.role === "assistant")?.parts ?? [];
}

describe("工具结果里的图", () => {
  it("结果里有 /v1/blobs/ 的 imageUrl：追加一个 attachment 片段，content 是合法 JSON", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "hibot-image-"));
    const imagePath = join(workspaceRoot, "cat.png");
    const payload = JSON.stringify({ ok: true, imageUrl: BLOB, path: imagePath, bytes: 123_456, width: 1024, height: 1024 });
    const provider = scriptedProvider([
      toolCallEvents("call-img", "run_command", { command: echoCommand(payload) }),
      textEvents("画好了"),
    ]);
    const host = makeHost({ provider, workspaceRoot });
    const sessionId = await createSession(host.app);

    const sent = await host.app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "画一只猫", clientMessageId: "img-1" }),
    });
    expect(sent.status).toBe(200);

    const parts = assistantParts(host, sessionId);
    const attachments = parts.filter((part) => part.kind === "attachment");
    expect(attachments).toHaveLength(1);
    const content = JSON.parse(attachments[0]?.content ?? "{}") as {
      kind?: string;
      url?: string;
      path?: string;
      alt?: string;
      width?: number;
      height?: number;
    };
    expect(content.kind).toBe("image");
    expect(content.url).toBe(BLOB);
    expect(content.path).toBe(imagePath);
    // 宽高原样带过去：渲染器靠它先把那一行撑好，不然虚拟滚动会跳一次
    expect(content.width).toBe(1024);
    expect(content.height).toBe(1024);
    // run_command 没有 prompt 参数：没有提示词就**不传** alt，而不是编一个空串
    expect(content.alt).toBeUndefined();
    // 图紧跟在这张工具卡之后：片段顺序就是渲染顺序
    const kinds = parts.map((part) => part.kind);
    expect(kinds[kinds.indexOf("tool_call") + 1]).toBe("attachment");
    host.db.close();
  });

  it("宽高不是正整数、或者只给了一个：两个都不带（假的框比没有更糟）", async () => {
    // 虚拟滚动会拿它当行高：0、负数、小数、"1024" 这种字符串都会排出错的框
    const cases: Array<Record<string, unknown>> = [
      { width: 0, height: 1024 },
      { width: 1024, height: -1 },
      { width: 1024.5, height: 1024.5 },
      { width: "1024", height: "1024" },
      { width: 1024 },
    ];
    for (const dims of cases) {
      const workspaceRoot = mkdtempSync(join(tmpdir(), "hibot-image-dims-"));
      const payload = JSON.stringify({
        ok: true,
        imageUrl: BLOB,
        path: join(workspaceRoot, "cat.png"),
        bytes: 10,
        ...dims,
      });
      const provider = scriptedProvider([
        toolCallEvents("call-bad-dims", "run_command", { command: echoCommand(payload) }),
        textEvents("画好了"),
      ]);
      const host = makeHost({ provider, workspaceRoot });
      try {
        const sessionId = await createSession(host.app);
        const sent = await host.app.request(`/v1/sessions/${sessionId}/messages`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ text: "画一只猫", clientMessageId: "img-dims" }),
        });
        expect(sent.status).toBe(200);

        const content = JSON.parse(
          assistantParts(host, sessionId).find((part) => part.kind === "attachment")?.content ?? "{}",
        ) as Record<string, unknown>;
        // 图本身照样显示（url 是对的）：只是不带宽高
        expect(content.kind).toBe("image");
        expect("width" in content, JSON.stringify(dims)).toBe(false);
        expect("height" in content, JSON.stringify(dims)).toBe(false);
      } finally {
        host.db.close();
      }
    }
  });

  it("结果里没有 imageUrl：一个 attachment 片段都不加", async () => {
    const provider = scriptedProvider([
      toolCallEvents("call-noimg", "list_dir", { path: "." }),
      textEvents("目录里没有图"),
    ]);
    const host = makeHost({ provider });
    const sessionId = await createSession(host.app);

    const sent = await host.app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "看看有什么文件", clientMessageId: "img-2" }),
    });
    expect(sent.status).toBe(200);

    const parts = assistantParts(host, sessionId);
    expect(parts.some((part) => part.kind === "tool_call")).toBe(true);
    expect(parts.some((part) => part.kind === "attachment")).toBe(false);
    host.db.close();
  });
});
