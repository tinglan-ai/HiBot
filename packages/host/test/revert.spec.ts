import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RunPreview, RunRevertResult } from "@hibot/protocol";
import { auth, createSession, makeHost, scriptedProvider, textEvents, toolCallEvents } from "./helpers.js";

/**
 * 「撤销这一轮」（B0 后半段）。
 *
 * 断言一律落到**磁盘上的字节**：撤销"成功"这件事，只有文件真的回了原样才算数。
 * 用 Buffer 比较（readFileSync 不带编码）是因为中文、CRLF、BOM 都要原样回来——
 * 走文本读写的实现在这里当场露馅。
 */

type Host = ReturnType<typeof makeHost>;

/** 这条会话里所有工具卡。工具卡内容就是宿主写进片段的 JSON */
function toolCards(host: Host, sessionId: string): Array<Record<string, unknown>> {
  return host.messages
    .listBySession(sessionId, 50)
    .flatMap((message) => message.parts.filter((part) => part.kind === "tool_call"))
    .map((part) => JSON.parse(part.content) as Record<string, unknown>);
}

async function say(host: Host, sessionId: string, text: string, clientMessageId = "rev-1"): Promise<void> {
  const res = await host.app.request(`/v1/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ sessionId, text, clientMessageId }),
  });
  expect(res.status).toBe(200);
}

async function revert(host: Host, runId: unknown): Promise<RunRevertResult> {
  const res = await host.app.request(`/v1/runs/${String(runId)}/revert`, { method: "POST", headers: auth });
  expect(res.status).toBe(200);
  return RunRevertResult.parse(await res.json());
}

describe("撤销这一轮", () => {
  it("一轮改 3 个文件：撤销后逐字节一致；再撤一次回到撤销前", async () => {
    const originals: Record<string, string> = {
      "a.txt": "第一行\r\n第二行\r\n",
      "b.md": "中文内容，带 CRLF\r\n和 LF\n混在一起\n",
      "c.json": '{"键":"值","emoji":"🙂"}',
    };
    const host = makeHost({
      provider: scriptedProvider([
        toolCallEvents("c1", "write_file", { path: "a.txt", content: "改坏了 A" }),
        toolCallEvents("c2", "write_file", { path: "b.md", content: "改坏了 B" }),
        toolCallEvents("c3", "write_file", { path: "c.json", content: "改坏了 C" }),
        textEvents("三个都改好了"),
      ]),
    });
    try {
      for (const [name, text] of Object.entries(originals)) {
        writeFileSync(join(host.workspaceRoot, name), text, "utf8");
      }
      const sessionId = await createSession(host.app);
      await say(host, sessionId, "把这三个文件都改一下");

      const cards = toolCards(host, sessionId);
      expect(cards.map((card) => card["toolName"])).toEqual(["write_file", "write_file", "write_file"]);
      // 三张卡属于同一轮：同一个 runId，而且都标了"可撤销"
      const runIds = new Set(cards.map((card) => card["runId"]));
      expect(runIds.size).toBe(1);
      const runId = [...runIds][0];
      expect(typeof runId).toBe("string");
      expect(cards.every((card) => card["revertable"] === true)).toBe(true);

      // 撤销前的清单：三条都是"恢复"，没有撤不回来的
      const previewRes = await host.app.request(`/v1/runs/${String(runId)}`, { headers: auth });
      expect(previewRes.status).toBe(200);
      const preview = RunPreview.parse(await previewRes.json());
      expect(preview.files.map((file) => file.action)).toEqual(["restore", "restore", "restore"]);
      expect(preview.files.map((file) => file.path)).toEqual(
        Object.keys(originals).map((name) => join(host.workspaceRoot, name)),
      );

      const reverted = await revert(host, runId);
      expect(reverted.restored).toHaveLength(3);
      expect(reverted.removed).toEqual([]);
      expect(reverted.failedFiles).toEqual([]);
      for (const [name, text] of Object.entries(originals)) {
        expect(readFileSync(join(host.workspaceRoot, name)), name).toEqual(Buffer.from(text, "utf8"));
      }

      // 撤销本身可撤销：拿 undoRunId 再放一遍，回到"改坏了"的状态
      const undone = await revert(host, reverted.undoRunId);
      expect(undone.restored).toHaveLength(3);
      expect(readFileSync(join(host.workspaceRoot, "a.txt"), "utf8")).toBe("改坏了 A");
    } finally {
      host.db.close();
    }
  });

  it("那一轮新建的文件被删掉，没被碰过的文件一根汗毛不动", async () => {
    const host = makeHost({
      provider: scriptedProvider([
        toolCallEvents("c1", "write_file", { path: "created.txt", content: "这一轮新建的\n" }),
        textEvents("建好了"),
      ]),
    });
    try {
      const created = join(host.workspaceRoot, "created.txt");
      const untouched = join(host.workspaceRoot, "untouched.txt");
      writeFileSync(untouched, "用户自己的文件\n", "utf8");
      const sessionId = await createSession(host.app);
      await say(host, sessionId, "新建一个文件");

      const runId = toolCards(host, sessionId)[0]?.["runId"];
      const previewRes = await host.app.request(`/v1/runs/${String(runId)}`, { headers: auth });
      expect(RunPreview.parse(await previewRes.json()).files.map((file) => file.action)).toEqual(["delete"]);

      const reverted = await revert(host, runId);
      expect(reverted.removed).toEqual([created]);
      expect(existsSync(created)).toBe(false);
      // 只有这一轮记过的路径才会被回放
      expect(readFileSync(untouched, "utf8")).toBe("用户自己的文件\n");
    } finally {
      host.db.close();
    }
  });

  it("只读的一轮：卡片不标可撤销，预览与撤销都 404（不给点了会报错的按钮）", async () => {
    const host = makeHost({
      provider: scriptedProvider([
        toolCallEvents("c1", "read_file", { path: "notes.txt" }),
        textEvents("读完了"),
      ]),
    });
    try {
      writeFileSync(join(host.workspaceRoot, "notes.txt"), "内容\n", "utf8");
      const sessionId = await createSession(host.app);
      await say(host, sessionId, "读一下 notes.txt");

      const card = toolCards(host, sessionId)[0];
      // runId 还是有的（这一轮确实有身份），但"没有可撤销的改动"
      expect(typeof card?.["runId"]).toBe("string");
      expect(card?.["revertable"]).toBe(false);

      const runId = card?.["runId"];
      const previewRes = await host.app.request(`/v1/runs/${String(runId)}`, { headers: auth });
      expect(previewRes.status).toBe(404);
      expect(((await previewRes.json()) as { detail?: string }).detail ?? "").toContain("没有可撤销");
      const revertRes = await host.app.request(`/v1/runs/${String(runId)}/revert`, {
        method: "POST",
        headers: auth,
      });
      expect(revertRes.status).toBe(404);
    } finally {
      host.db.close();
    }
  });

  it("有一份撤不回来时如实报出来，已经成功的那些不回滚", async () => {
    const host = makeHost();
    try {
      // 造一真一假两份记录：真的那份有备份能恢复，假的那份是"软链/目录"（Windows 上造不出来，
      // 直接写进表——这正是 backup 失败与 unsupported 要落库的意义）
      const runId = "run-mixed";
      const restorable = join(host.workspaceRoot, "restore-me.txt");
      writeFileSync(restorable, "改坏了", "utf8");
      const backup = join(host.workspaceRoot, ".backup", runId, "restore-me.txt");
      mkdirSync(join(host.workspaceRoot, ".backup", runId), { recursive: true });
      writeFileSync(backup, "原样\n", "utf8");
      host.fileSnapshots.record({
        runId,
        absPath: restorable,
        backupPath: backup,
        kind: "file",
        createdAt: 1,
      });
      host.fileSnapshots.record({
        runId,
        absPath: join(host.workspaceRoot, "a-dir"),
        kind: "unsupported",
        reason: "目录",
        createdAt: 2,
      });

      const reverted = await revert(host, runId);
      expect(reverted.restored).toEqual([restorable]);
      expect(reverted.failedFiles).toHaveLength(1);
      expect(reverted.failedFiles[0]?.reason).toContain("目录");
      // 成功的那一份真的恢复了，而且没有被"部分失败"拖回去
      expect(readFileSync(restorable, "utf8")).toBe("原样\n");
    } finally {
      host.db.close();
    }
  });
});
