import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";



/**
 * 递归删除命令：两边都命中 decide() 的 cmd.recursive_delete（要审批、不可记住），
 * 同时又都是真能跑的命令——"允许"分支才能验证到底执行没执行。
 */
const RECURSIVE_DELETE = process.platform === "win32" ? "rmdir /s /q build" : "rm -rf build";

/** 宿主认的脚本格式：模型第一轮发起一次工具调用，之后回文本收尾。 */
const toolCallScript = (command: string): string =>
  `tool_call:run_command:${JSON.stringify({ command })}`;

/**
 * 起一台真 Electron：独立 HIBOT_HOME + 脚本化模型。
 * 工作区里预置 build/keep.txt：拒绝时它必须还在，允许时它必须被删掉。
 */
async function openApp(script: string) {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-approval-"));
  const workspace = join(home, "workspace");
  const buildDir = join(workspace, "build");
  const marker = join(buildDir, "keep.txt");
  mkdirSync(buildDir, { recursive: true });
  writeFileSync(marker, "递归删除会把这里清空");

  // 某些环境会设置 ELECTRON_RUN_AS_NODE=1，那会让 electron.exe 退化成纯 Node，
  // 永远起不了窗口。必须显式清掉。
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
      buildDir,
      marker,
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

test("危险命令触发审批卡：拒绝后卡片消失、工具卡终态为已拒绝、命令没执行", async () => {
  const session = await openApp(toolCallScript(RECURSIVE_DELETE));
  try {
    const { win } = session;
    await win.locator("[data-testid=composer]").fill("删掉 build 目录");
    await win.locator("[data-testid=composer]").press("Enter");

    // 1) 审批卡出现，说清楚要跑什么、为什么拦
    const card = win.locator("[data-testid=approval-card]");
    await expect(card).toBeVisible({ timeout: 20_000 });
    await expect(card).toContainText(RECURSIVE_DELETE);
    await expect(card).toContainText("递归删除");
    // 递归删除不提供"记住"：没有「总是允许」
    await expect(card.locator("[data-testid=approval-always]")).toHaveCount(0);

    // 2) 拒绝 → 卡片消失
    await card.locator("[data-testid=approval-deny]").click();
    await expect(card).toHaveCount(0, { timeout: 20_000 });

    // 3) 工具卡落到终态「已拒绝」，回合以助手文本收尾
    const toolCard = win.locator("[data-testid=tool-card]");
    await expect(toolCard.locator(".tool__status")).toHaveText("已拒绝", { timeout: 20_000 });
    await expect(toolCard).toContainText("用户拒绝了");
    await expect(win.locator("[data-testid=bot-text]").first()).toContainText("操作处理完成", {
      timeout: 20_000,
    });
    await expect(win.locator(".caret")).toHaveCount(0, { timeout: 20_000 });

    // 4) 拒绝必须是"真没执行"，而不只是 UI 换了个字
    expect(existsSync(session.marker)).toBe(true);
    expect(existsSync(session.buildDir)).toBe(true);
  } finally {
    await session.close();
  }
});

test("审批卡显示影响面与可复制的绝对路径", async () => {
  const session = await openApp(`tool_call:delete_path:${JSON.stringify({ path: "build", recursive: true })}`);
  try {
    const { win } = session;
    await win.locator("[data-testid=composer]").fill("删掉 build 目录");
    await win.locator("[data-testid=composer]").press("Enter");

    const card = win.locator("[data-testid=approval-card]");
    await expect(card).toBeVisible({ timeout: 20_000 });

    // 影响面：不是工具名，而是一句人能读懂、能据此拒绝的话
    await expect(card.locator("[data-testid=approval-impact]")).toContainText(
      "将删除该路径及其全部内容，无法撤销",
    );
    await expect(card.locator("[data-testid=approval-high-risk]")).toHaveText("高风险");

    // 目标路径必须是绝对路径，原样显示（相对路径在卡片上没法核对）
    const target = card.locator("[data-testid=approval-target]");
    await expect(target).toHaveText(join(session.workspace, "build"));
    await expect(card.locator("[data-testid=approval-copy]")).toBeVisible();

    await card.locator("[data-testid=approval-deny]").click();
    await expect(card).toHaveCount(0, { timeout: 20_000 });
  } finally {
    await session.close();
  }
});

test("普通命令不弹审批卡：直接执行并显示完成", async () => {
  const session = await openApp(toolCallScript("echo hi"));
  try {
    const { win } = session;
    await win.locator("[data-testid=composer]").fill("跑个 echo");
    await win.locator("[data-testid=composer]").press("Enter");

    // 没有任何审批卡：allow 分支直接执行
    const toolCard = win.locator("[data-testid=tool-card]");
    await expect(toolCard).toBeVisible({ timeout: 20_000 });
    await expect(win.locator("[data-testid=approval-card]")).toHaveCount(0);

    // 工具卡终态「完成」，摘要带真实退出码，回合以助手文本收尾
    await expect(toolCard.locator(".tool__status")).toHaveText("完成", { timeout: 20_000 });
    await expect(toolCard).toContainText("退出码 0");
    await expect(win.locator("[data-testid=bot-text]").first()).toContainText("操作处理完成", {
      timeout: 20_000,
    });
    await expect(win.locator(".caret")).toHaveCount(0, { timeout: 20_000 });
  } finally {
    await session.close();
  }
});

test("危险命令选择「允许这一次」：审批放行后命令真的执行", async () => {
  const session = await openApp(toolCallScript(RECURSIVE_DELETE));
  try {
    const { win } = session;
    await win.locator("[data-testid=composer]").fill("清掉 build 目录");
    await win.locator("[data-testid=composer]").press("Enter");

    const card = win.locator("[data-testid=approval-card]");
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card.locator("[data-testid=approval-once]").click();
    await expect(card).toHaveCount(0, { timeout: 20_000 });

    // 放行后工具卡是「完成」而不是「已拒绝」
    const toolCard = win.locator("[data-testid=tool-card]");
    await expect(toolCard.locator(".tool__status")).toHaveText("完成", { timeout: 20_000 });
    await expect(toolCard).toContainText("退出码 0");
    await expect(win.locator("[data-testid=bot-text]").first()).toContainText("操作处理完成", {
      timeout: 20_000,
    });
    await expect(win.locator(".caret")).toHaveCount(0, { timeout: 20_000 });

    // 放行必须真的落到执行：工作区里的 build 目录已经不在
    expect(existsSync(session.marker)).toBe(false);
    expect(existsSync(session.buildDir)).toBe(false);
  } finally {
    await session.close();
  }
});
