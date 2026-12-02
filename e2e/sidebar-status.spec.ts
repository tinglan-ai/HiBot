import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * F3 侧栏状态点三态（运行中 / 等待审批 / 失败）。
 *
 * 状态点算的是 `App.tsx` 里那段内联表达式：
 *   - 当前 Bot：error → failed；有待批审批 → waiting；正在流式/正在输入 → running；否则 idle
 *   - 非当前 Bot：有待批审批 → waiting；否则 idle
 *   - idle 时不渲染这个 span
 *
 * 这段逻辑抽不出纯函数（依赖 pending、streamingId、typingAgentIds 三份运行时状态），
 * 所以这里用真 Electron 把三种状态各造一遍——只断言"某个分支存在"是假的，
 * 必须看见 `data-state` 真的跟着状态走，并且切走之后还在。
 */

/** 宿主认的脚本格式：模型第一轮发起一次工具调用，之后回文本收尾。 */
const toolCallScript = (command: string): string => `tool_call:run_command:${JSON.stringify({ command })}`;

/** 递归删除：两边都命中审批（不可记住），拿它稳定造出"等待确认" */
const RECURSIVE_DELETE = process.platform === "win32" ? "rmdir /s /q build" : "rm -rf build";

interface Session {
  win: Page;
  close(): Promise<void>;
}

/**
 * 起一台真 Electron。D2：临时 `HIBOT_HOME` + `electronArgs(home)`，跑完删干净，
 * 绝不碰 `%USERPROFILE%/.hibot`。
 */
async function openApp(env: Record<string, string>, prepare?: (home: string) => void): Promise<Session> {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-sidebar-status-"));
  prepare?.(home);
  const { ELECTRON_RUN_AS_NODE: _ignored, ...inherited } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...inherited, HIBOT_HEADLESS: "1", HIBOT_HOME: home, ...env },
  });
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
    return {
      win,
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
    await app.close().catch(() => undefined);
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      /* 交给系统清理 */
    }
    throw error;
  }
}

/** 某一个 Bot 行上的状态点 */
function dotOf(win: Page, botName: string) {
  return win.locator("[data-testid=bot-row]").filter({ hasText: botName }).locator("[data-testid=bot-status]");
}

test("运行中：当前 Bot 行出现 running 状态点，回复结束后归零", async () => {
  // 节流 mock：不加延迟的话回显几毫秒就结束，E2E 抓不到 running
  const session = await openApp({ HIBOT_MOCK_SCRIPT: "echo", HIBOT_MOCK_DELAY_MS: "400" });
  try {
    const { win } = session;
    await win.locator("[data-testid=composer]").fill("状态点运行中");
    await win.locator("[data-testid=composer]").press("Enter");

    const dot = dotOf(win, "HiBot");
    await expect(dot).toHaveAttribute("data-state", "running", { timeout: 20_000 });
    // 颜色靠 class 生效，data-state 只给断言用：两样都得对上
    await expect(dot).toHaveClass(/bot-item__status--running/);
    await expect(dot).toHaveAttribute("aria-label", "正在回复");

    // 回合结束后必须消失（idle 不渲染这个 span），不能留一个"一直在回"的假状态
    await expect(win.locator("[data-testid=bot-status]")).toHaveCount(0, { timeout: 30_000 });
    await expect(win.locator("[data-testid=bot-text]").last()).toContainText("状态点运行中", { timeout: 20_000 });
  } finally {
    await session.close();
  }
});

test("等待确认：审批挂起时是 waiting，切到别的 Bot 后它仍在", async () => {
  const session = await openApp(
    { HIBOT_MOCK_SCRIPT: toolCallScript(RECURSIVE_DELETE) },
    (home) => {
      // 工作区里预置 build/：递归删除才会真的要求审批
      mkdirSync(join(home, "workspace", "build"), { recursive: true });
      writeFileSync(join(home, "workspace", "build", "keep.txt"), "审批用例的标记文件");
    },
  );
  try {
    const { win } = session;
    await win.locator("[data-testid=composer]").fill("删掉 build 目录");
    await win.locator("[data-testid=composer]").press("Enter");

    const hibotDot = dotOf(win, "HiBot");
    await expect(hibotDot).toHaveAttribute("data-state", "waiting", { timeout: 20_000 });
    await expect(hibotDot).toHaveClass(/bot-item__status--waiting/);
    await expect(hibotDot).toHaveAttribute("aria-label", "等待确认");
    // 审批卡确实在等，不是凭空点亮一个点
    await expect(win.locator("[data-testid=approval-card]").first()).toBeVisible({ timeout: 20_000 });

    // 新建一只 Bot 并切过去：当前 Bot 换人，旧 Bot 的等待点必须留着
    await win.locator("[data-testid=bot-new]").click();
    await win.locator("[data-testid=bot-name]").fill("状态点副手");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=current-bot]")).toContainText("状态点副手", { timeout: 15_000 });

    // 切走之后：HiBot 仍是 waiting（非当前 Bot 也认审批），新 Bot 没有点（idle）
    await expect(hibotDot).toHaveAttribute("data-state", "waiting");
    await expect(win.locator("[data-testid=bot-row]").filter({ hasText: "状态点副手" }).locator("[data-testid=bot-status]")).toHaveCount(0);
    await expect(win.locator("[data-testid=bot-status]")).toHaveCount(1);
  } finally {
    await session.close();
  }
});

test("失败：回复报错时是 failed，重新生成成功后消失", async () => {
  const session = await openApp({ HIBOT_MOCK_SCRIPT: "fail_once:echo" });
  try {
    const { win } = session;
    await win.locator("[data-testid=composer]").fill("这句第一次会失败");
    await win.locator("[data-testid=composer]").press("Enter");

    const dot = dotOf(win, "HiBot");
    await expect(dot).toHaveAttribute("data-state", "failed", { timeout: 20_000 });
    await expect(dot).toHaveClass(/bot-item__status--failed/);
    await expect(dot).toHaveAttribute("aria-label", "回复失败");
    await expect(win.locator("[data-testid=error-bar]")).toBeVisible({ timeout: 20_000 });

    // 重跑成功：错误清掉，点也随之消失——否则用户会一直看见一个假的"失败"
    await win.locator("[data-testid=error-retry]").click();
    await expect(win.locator("[data-testid=bot-text]").last()).toContainText("这句第一次会失败", { timeout: 20_000 });
    await expect(win.locator("[data-testid=bot-status]")).toHaveCount(0, { timeout: 30_000 });
  } finally {
    await session.close();
  }
});
