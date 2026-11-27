import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 「撤销这一轮」的真机验收（B0）。
 *
 * 断言落在两处，缺一不可：
 * - **磁盘上的字节**：撤销"成功"只有文件真回了原样才算数（用 Buffer 比，中文与 CRLF 都要原样）；
 * - **界面上的文案**：确认框必须逐条列出会动哪些文件、有哪几个撤不回来——
 *   那是用户点头之前唯一的依据。
 */

/** 三个文件的原样：中文、CRLF、LF 混排、emoji 都在里面 */
const ORIGINALS: Record<string, string> = {
  "a.txt": "第一行\r\n第二行\r\n",
  "b.md": "中文内容，带 CRLF\r\n和 LF\n混在一起\n",
  "c.json": '{"键":"值","emoji":"🙂"}',
};

/** 一轮里连着改三个文件：脚本一行一次调用（见 createScriptedToolProvider） */
const THREE_WRITES = Object.keys(ORIGINALS)
  .map((name, index) => `tool_call:write_file:${JSON.stringify({ path: name, content: `改坏了 ${index + 1}` })}`)
  .join("\n");

async function openApp(script: string) {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-revert-"));
  const workspace = join(home, "workspace");
  mkdirSync(workspace, { recursive: true });
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;

  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: script },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    return {
      win,
      workspace,
      async say(text: string): Promise<void> {
        await win.locator("[data-testid=composer]").fill(text);
        await win.locator("[data-testid=composer]").press("Enter");
      },
      async close(): Promise<void> {
        await app.close();
        try {
          rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        } catch {
          // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
        }
      },
    };
  } catch (error) {
    await app.close().catch(() => {});
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    throw error;
  }
}

test("改 3 个文件 → 撤销这一轮 → 逐字节回到原样；再撤一次回到撤销前", async () => {
  const session = await openApp(THREE_WRITES);
  try {
    for (const [name, text] of Object.entries(ORIGINALS)) {
      writeFileSync(join(session.workspace, name), text, "utf8");
    }
    await session.say("把这三个文件都改一下");

    const status = session.win.locator("[data-testid=tool-card]").locator(".tool__status");
    await expect(status).toHaveCount(3, { timeout: 20_000 });
    await expect(status.last()).toHaveText("完成", { timeout: 20_000 });
    // 三张卡都属于同一轮：每张都有撤销入口
    await expect(session.win.locator("[data-testid=run-revert]")).toHaveCount(3);

    // 第一次点开：先看清单，再决定。只点开不确认时文件一个字都不能变
    await session.win.locator("[data-testid=run-revert]").first().click();
    const files = session.win.locator("[data-testid=run-revert-files] li");
    await expect(files).toHaveCount(3);
    for (const name of Object.keys(ORIGINALS)) {
      await expect(session.win.locator("[data-testid=run-revert-files]")).toContainText(name);
    }
    await expect(session.win.locator("[data-testid=run-revert-files]")).toContainText("恢复");
    expect(readFileSync(join(session.workspace, "a.txt"), "utf8")).toBe("改坏了 1");

    // 取消 = 什么都不做
    await session.win.locator("[data-testid=run-revert-cancel]").click();
    await expect(session.win.locator("[data-testid=run-revert-files]")).toHaveCount(0);
    expect(readFileSync(join(session.workspace, "a.txt"), "utf8")).toBe("改坏了 1");

    // 真的撤销
    await session.win.locator("[data-testid=run-revert]").first().click();
    await session.win.locator("[data-testid=run-revert-confirm]").click();
    await expect(session.win.locator("[data-testid=run-revert-result]")).toContainText("已恢复 3 个文件");
    for (const [name, text] of Object.entries(ORIGINALS)) {
      expect(readFileSync(join(session.workspace, name)), name).toEqual(Buffer.from(text, "utf8"));
    }

    // 撤销本身可撤销：再点一次回到撤销前（"改坏了"）的状态
    await session.win.locator("[data-testid=run-revert-undo]").click();
    await expect(session.win.locator("[data-testid=run-revert-result]")).toContainText("已恢复 3 个文件");
    expect(readFileSync(join(session.workspace, "a.txt"), "utf8")).toBe("改坏了 1");
  } finally {
    await session.close();
  }
});

test("那一轮新建的文件被删掉，没被碰过的文件不动", async () => {
  const session = await openApp(
    `tool_call:write_file:${JSON.stringify({ path: "created.txt", content: "这一轮新建的\n" })}`,
  );
  try {
    const untouched = join(session.workspace, "untouched.txt");
    writeFileSync(untouched, "用户自己的文件\n", "utf8");
    await session.say("新建一个文件");

    await expect(session.win.locator("[data-testid=tool-card]").locator(".tool__status")).toHaveText("完成", {
      timeout: 20_000,
    });
    await session.win.locator("[data-testid=run-revert]").first().click();
    // 本轮新建的，撤销就是删掉它——清单上必须是"删除"而不是"恢复"
    await expect(session.win.locator("[data-testid=run-revert-files]")).toContainText("删除");
    await session.win.locator("[data-testid=run-revert-confirm]").click();
    await expect(session.win.locator("[data-testid=run-revert-result]")).toContainText("删掉 1 个");

    expect(existsSync(join(session.workspace, "created.txt"))).toBe(false);
    expect(readFileSync(untouched, "utf8")).toBe("用户自己的文件\n");
  } finally {
    await session.close();
  }
});

test("只读的一轮没有撤销入口：不给点了会报错的按钮（老数据同理）", async () => {
  const session = await openApp(`tool_call:read_file:${JSON.stringify({ path: "notes.txt" })}`);
  try {
    writeFileSync(join(session.workspace, "notes.txt"), "只读的内容\n", "utf8");
    await session.say("读一下 notes.txt");

    await expect(session.win.locator("[data-testid=tool-card]").locator(".tool__status")).toHaveText("完成", {
      timeout: 20_000,
    });
    // 这一轮没记过快照：入口整个不出现，而不是出现了点下去报 404
    await expect(session.win.locator("[data-testid=run-revert]")).toHaveCount(0);
  } finally {
    await session.close();
  }
});
test("有文件撤不回来时界面上明说，不把已经成功的那些拖回去", async () => {
  const session = await openApp(
    [
      `tool_call:write_file:${JSON.stringify({ path: "keep.txt", content: "这一轮写进去的\n" })}`,
      `tool_call:delete_path:${JSON.stringify({ path: "build", recursive: true })}`,
    ].join("\n"),
  );
  try {
    // 一个普通文件（能撤销）+ 一个目录（删了就回不来，软链与目录都不做备份）
    writeFileSync(join(session.workspace, "keep.txt"), "原来的内容\n", "utf8");
    mkdirSync(join(session.workspace, "build"), { recursive: true });
    writeFileSync(join(session.workspace, "build", "a.js"), "x", "utf8");

    await session.say("把 keep.txt 改一下，再把 build 目录删掉");
    // 删除必然弹审批：批准这次操作
    const card = session.win.locator("[data-testid=approval-card]");
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card.locator("[data-testid=approval-once]").click();
    await expect(session.win.locator("[data-testid=tool-card]").locator(".tool__status").last()).toHaveText("完成", {
      timeout: 20_000,
    });

    await session.win.locator("[data-testid=run-revert]").first().click();
    // 确认框里就要把"撤不回来"单独说清，而不是等撤销完才提
    await expect(session.win.locator("[data-testid=run-revert-skip]")).toContainText("有 1 个撤不回来");
    await session.win.locator("[data-testid=run-revert-confirm]").click();

    await expect(session.win.locator("[data-testid=run-revert-result]")).toContainText("已恢复 1 个文件");
    // 没撤成的那一个要能看见原因
    await expect(session.win.locator("[data-testid=run-revert-failures]")).toContainText("build");
    await expect(session.win.locator("[data-testid=run-revert-failures]")).toContainText("目录");

    // 成功的那一个真的回去了；撤不回来的那个没有被"顺手删掉"
    expect(readFileSync(join(session.workspace, "keep.txt"), "utf8")).toBe("原来的内容\n");
    expect(existsSync(join(session.workspace, "build"))).toBe(false);
  } finally {
    await session.close();
  }
});
/** 转后台要 5 秒，所以这条用例的等待窗口按分钟算 */
const LONG = `node -e "console.log('bg');setTimeout(() => {}, 60000)"`;

test("任务详情里也能撤销这个任务的改动（同一个入口，换个范围）", async () => {
  test.setTimeout(120_000);
  const session = await openApp(
    [
      `tool_call:write_file:${JSON.stringify({ path: "report.md", content: "这一轮写的\n" })}`,
      `tool_call:run_command:${JSON.stringify({ command: LONG })}`,
    ].join("\n"),
  );
  try {
    writeFileSync(join(session.workspace, "report.md"), "原来的内容\n", "utf8");
    await session.say("写一份报告，然后跑一下构建");

    // 任务落库后徽标才亮：这一步要等过 5 秒的转后台窗口
    await expect(session.win.locator("[data-testid=jobs-badge]")).toBeVisible({ timeout: 40_000 });
    await session.win.locator("[data-testid=open-jobs]").click();
    await session.win.locator("[data-testid=job-view]").first().click();

    // 范围限定在任务面板里：会话里那张工具卡上也有一个同名按钮
    const button = session.win.locator("[data-testid=jobs-panel] [data-testid=run-revert]").first();
    await expect(button).toHaveText("撤销这个任务的所有改动", { timeout: 20_000 });
    await button.click();
    await expect(session.win.locator("[data-testid=run-revert-files]")).toContainText("report.md");
    await session.win.locator("[data-testid=run-revert-confirm]").click();
    await expect(session.win.locator("[data-testid=run-revert-result]")).toContainText("已恢复 1 个文件");
    expect(readFileSync(join(session.workspace, "report.md"), "utf8")).toBe("原来的内容\n");
  } finally {
    await session.close();
  }
});
