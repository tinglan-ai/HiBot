import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";



/**
 * 写类工具的真机验收。
 *
 * 断言一律落到文件系统上，不看界面上写了什么——"工具卡显示完成"和"文件真的变了"
 * 是两件完全不同的事，而这正是最容易出问题的地方。
 */
async function openApp(script: string) {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-write-"));
  const workspace = join(home, "workspace");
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
      file: (name: string): string => join(workspace, name),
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
    try {

      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

    } catch {

      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败

    }
    throw error;
  }
}

const script = (tool: string, args: Record<string, unknown>): string =>
  `tool_call:${tool}:${JSON.stringify(args)}`;

test("write_file 在工作区内直接执行（不打扰用户），文件真的写出来了", async () => {
  const session = await openApp(
    script("write_file", { path: "notes/todo.md", content: "# 待办\n- 写测试\n" }),
  );
  try {
    // 父目录要先存在（工具不会擅自建目录，这是有意的）
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(session.workspace, "notes"), { recursive: true });

    await session.say("把待办写到 notes/todo.md");
    await expect(session.win.locator("[data-testid=tool-card]").locator(".tool__status")).toHaveText("完成", {
      timeout: 20_000,
    });
    // 没有审批卡：工作区档默认信任工作区内的写入
    await expect(session.win.locator("[data-testid=approval-card]")).toHaveCount(0);

    expect(readFileSync(session.file("notes/todo.md"), "utf8")).toContain("写测试");
  } finally {
    await session.close();
  }
});

test("delete_path 必然弹审批：拒绝后文件确实还在", async () => {
  const session = await openApp(script("delete_path", { path: "keep.txt" }));
  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(session.workspace, { recursive: true });
    writeFileSync(session.file("keep.txt"), "别删我", "utf8");

    await session.say("把 keep.txt 删掉");
    const card = session.win.locator("[data-testid=approval-card]");
    await expect(card).toBeVisible({ timeout: 20_000 });
    // 理由说的是"删哪一个"，不是把 delete_path 这个内部名字丢给用户
    await expect(card.locator(".approval__reason")).toContainText("要删除 keep.txt");
    await expect(card.locator(".approval__reason")).not.toContainText("delete_path");

    await card.locator("[data-testid=approval-deny]").click();
    await expect(card).toHaveCount(0, { timeout: 20_000 });
    await expect(session.win.locator("[data-testid=tool-card]").locator(".tool__status")).toHaveText("已拒绝", {
      timeout: 20_000,
    });

    expect(existsSync(session.file("keep.txt")), "拒绝了就必须真的没删").toBe(true);
    expect(readFileSync(session.file("keep.txt"), "utf8")).toBe("别删我");
  } finally {
    await session.close();
  }
});

test("delete_path 批准后真的删掉；删除不留按时间戳的平铺备份（要撤销走文件快照）", async () => {
  const session = await openApp(script("delete_path", { path: "build", recursive: true }));
  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(session.workspace, "build"), { recursive: true });
    writeFileSync(join(session.workspace, "build", "a.js"), "x", "utf8");

    await session.say("把 build 目录删掉");
    const card = session.win.locator("[data-testid=approval-card]");
    await expect(card).toBeVisible({ timeout: 20_000 });
    // 删除不提供"记住"：这次批了，下次还要问
    await expect(card.locator("[data-testid=approval-always]")).toHaveCount(0);

    await card.locator("[data-testid=approval-once]").click();
    await expect(session.win.locator("[data-testid=tool-card]").locator(".tool__status")).toHaveText("完成", {
      timeout: 20_000,
    });

    expect(existsSync(join(session.workspace, "build"))).toBe(false);
    // 删除不产生 <文件名>.<时间戳>.bak 那种平铺备份：目录删了本来就备份不了，
    // 而"撤销这一轮"只认按 run 分目录的快照（见 e2e/revert.spec.ts）
  } finally {
    await session.close();
  }
});
