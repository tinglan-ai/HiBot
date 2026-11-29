import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 全局权限档位能在设置里改了（设置 → 权限）。
 *
 * 这条的真实缺口是"界面说了真话却给出路"：Bot 设置里能选「完全」，
 * 但只要宿主的全局档位是「工作区」它就永远不生效，而界面上没有任何入口能改那个全局值。
 * 补上出口之后必须验三件只有真进程说了算的事：
 *   1. 改成「完全」之后，Bot 表单里那句"选它不会生效"必须消失（上限真的放开了）；
 *   2. 改回「工作区」之后它必须回来（不是一次性把开关拨过去就完事）；
 *   3. 重启之后还是上一次设的值（落盘了，而不是只活在这个进程里）。
 */

function cleanup(home: string): void {
  try {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  } catch {
    // Windows 上退出后临时目录可能还被占用，交给系统清理
  }
}

async function launch(home: string): Promise<{ app: ElectronApplication; win: Page }> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
  return { app, win };
}

/** 打开设置，等「权限」区拿到宿主现状（没拉到之前三个档位是禁用的） */
async function openSettings(win: Page): Promise<void> {
  await win.locator("[data-testid=open-settings]").click();
  await win.getByTestId("settings-nav-permission").click();
  await expect(win.locator("[data-testid=settings-permission]")).toBeVisible({ timeout: 15_000 });
  await expect(win.locator("[data-testid=settings-permission-workspace]")).toBeEnabled({ timeout: 10_000 });
}

async function closeSettings(win: Page): Promise<void> {
  await win.getByRole("button", { name: "关闭设置", exact: true }).click();
  await expect(win.locator("[data-testid=settings-panel]")).toHaveCount(0, { timeout: 10_000 });
}

/**
 * 打开 Bot 表单并选中「完全」。
 *
 * HIBOT_HEADLESS 下窗口从不 show()，Chromium 的动画时钟不往前走：
 * 档位那条 120ms 过渡会永远停在第一帧（tier-risk.spec.ts 踩过一次）。
 * 关掉过渡，量到的/截到的才是终态。
 */
async function openBotFormAtFull(win: Page): Promise<void> {
  await win.locator("[data-testid=bot-edit]").click();
  await expect(win.locator("[data-testid=bot-form]")).toBeVisible({ timeout: 10_000 });
  await win.addStyleTag({ content: ".bot-tier__option { transition: none !important; }" });
  await win.locator("[data-testid=bot-tier-full]").click();
  await expect(win.locator("[data-testid=bot-tier-full]")).toHaveAttribute("aria-pressed", "true");
}

/** 落盘的那份配置：界面对了但文件没写，重启就会打回原样 */
function readPermissionFile(home: string): unknown {
  try {
    return JSON.parse(readFileSync(join(home, "permission.json"), "utf8"));
  } catch {
    return null;
  }
}

test("设置里改全局档位：Bot 的上限跟着变，改回去也立刻回来，重启后还在", async () => {
  test.setTimeout(300_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-permission-"));

  try {
    // ── 第一段：默认（工作区）+ 改成「完全」之后 Bot 表单不再说"不会生效" ──
    {
      const { app, win } = await launch(home);
      try {
        await openSettings(win);

        // 默认档是工作区，来源是默认值：第一次进来必须说清这两件事
        await expect(win.locator("[data-testid=settings-permission-workspace]")).toHaveAttribute(
          "aria-pressed",
          "true",
        );
        await expect(win.locator("[data-testid=settings-permission-source]")).toContainText("当前来源：默认值");
        // 没选「完全」时不摆警示：警示不是装饰，它要跟着当前档位走
        await expect(win.locator("[data-testid=settings-permission-warn]")).toHaveCount(0);
        // 说明块必须说清"这是硬上限，Bot 只能更严"
        await expect(win.locator("[data-testid=settings-permission-note]")).toContainText("硬上限");

        // 权限在「系统」上面：先答"它能动我多少东西"，再答"应用怎么活着"
        const nav = win.getByRole("navigation", { name: "设置分类" });
        const labels = await nav.getByRole("button").allTextContents();
        expect(labels).toContain("权限");
        expect(labels.indexOf("系统")).toBeGreaterThan(labels.indexOf("权限"));
        await expect(nav.getByTestId("settings-nav-permission")).toHaveAttribute("aria-pressed", "true");
        await expect(win.getByTestId("settings-save")).toHaveCount(0);
        await nav.getByTestId("settings-nav-system").click();
        await expect(nav.getByTestId("settings-nav-system")).toHaveAttribute("aria-pressed", "true");
        await expect(win.getByTestId("settings-permission")).toHaveCount(0);
        await expect(win.getByTestId("settings-system")).toBeVisible();
        await win.getByTestId("settings-close-tray").click({ trial: true });
        await nav.getByTestId("settings-nav-providers").click();
        await expect(win.locator(".settings__form").getByTestId("settings-save")).toBeVisible();
        await expect(win.locator(".settings__form").getByTestId("settings-test")).toBeVisible();
        await nav.getByTestId("settings-nav-image").click();
        await expect(win.getByTestId("settings-image")).toBeVisible();
        await expect(win.getByTestId("settings-save")).toHaveCount(0);

        await closeSettings(win);

        // 基线：上限还是工作区，选「完全」会被当场告知不会生效（这条原本就守着的真话）
        await openBotFormAtFull(win);
        await expect(win.locator("[data-testid=bot-tier-cap]")).toContainText("选它不会生效");
        await expect(win.locator("[data-testid=bot-tier-ceiling]")).toContainText("设置 → 权限");
        await win.locator("[data-testid=bot-save]").click();
        await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0, { timeout: 10_000 });

        // 改成「完全」：代价必须当场写在按钮下面
        await openSettings(win);
        await win.locator("[data-testid=settings-permission-full]").click();
        await expect(win.locator("[data-testid=settings-permission-full]")).toHaveAttribute("aria-pressed", "true");
        await expect(win.locator("[data-testid=settings-permission-warn]")).toBeVisible();
        await expect(win.locator("[data-testid=settings-permission-warn]")).toContainText("工作区以外的路径");
        // 改完立刻生效的说法要出现在界面上，而不是让用户自己去猜什么时候生效
        await expect(win.locator("[data-testid=settings-permission-status]")).toContainText("已生效");
        await expect(win.locator("[data-testid=settings-permission-source]")).toContainText("当前来源：你设置的");
        // 代价要写全：不只是"越界"，还包括"能执行任意命令"
        await expect(win.locator("[data-testid=settings-permission-warn]")).toContainText("执行任意命令");
        // 暗色下换的是值不是另一条规则：警告底色走语义 token，不能是透明的
        await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
        const darkBg = await win
          .locator("[data-testid=settings-permission-warn]")
          .evaluate((el) => getComputedStyle(el).backgroundColor);
        expect(darkBg).not.toBe("rgba(0, 0, 0, 0)");
        await win.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
        // 真的落了盘：只改内存的话重启就没了
        expect(readPermissionFile(home)).toEqual({ global: "full" });

        await closeSettings(win);

        // ① 上限是「完全」了：同样的选择不再有那条警示
        await win.locator("[data-testid=bot-edit]").click();
        await expect(win.locator("[data-testid=bot-form]")).toBeVisible({ timeout: 10_000 });
        await expect(win.locator("[data-testid=bot-tier-full]")).toHaveAttribute("aria-pressed", "true", {
          timeout: 10_000,
        });
        await expect(win.locator("[data-testid=bot-tier-ceiling]")).toContainText("当前上限：完全");
        await expect(win.locator("[data-testid=bot-tier-cap]")).toHaveCount(0);

        // ── 第二段：改回去，「不会生效」必须回来 ──
        await win.locator("[data-testid=bot-cancel]").click();
        await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0, { timeout: 10_000 });

        await openSettings(win);
        await win.locator("[data-testid=settings-permission-workspace]").click();
        await expect(win.locator("[data-testid=settings-permission-workspace]")).toHaveAttribute(
          "aria-pressed",
          "true",
        );
        await expect(win.locator("[data-testid=settings-permission-warn]")).toHaveCount(0);
        await expect(win.locator("[data-testid=settings-permission-source]")).toContainText("当前来源：你设置的");
        expect(readPermissionFile(home)).toEqual({ global: "workspace" });
        await closeSettings(win);

        // ② 改回工作区之后，同一只 Bot（档位还是「完全」）又被提醒
        await win.locator("[data-testid=bot-edit]").click();
        await expect(win.locator("[data-testid=bot-form]")).toBeVisible({ timeout: 10_000 });
        await expect(win.locator("[data-testid=bot-tier-ceiling]")).toContainText("当前上限：工作区", {
          timeout: 10_000,
        });
        await expect(win.locator("[data-testid=bot-tier-cap]")).toContainText("选它不会生效");
        await win.locator("[data-testid=bot-cancel]").click();
        await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0, { timeout: 10_000 });

        // 留在「完全」上，好让下一次启动验的是"非默认值"而不是碰巧撞上默认值
        await openSettings(win);
        await win.locator("[data-testid=settings-permission-full]").click();
        await expect(win.locator("[data-testid=settings-permission-full]")).toHaveAttribute("aria-pressed", "true");
      } finally {
        await app.close();
      }
    }

    expect(readPermissionFile(home)).toEqual({ global: "full" });

    // ── 第三段：重启之后还是上一次设的值 ──
    {
      const { app, win } = await launch(home);
      try {
        await openSettings(win);
        await expect(win.locator("[data-testid=settings-permission-full]")).toHaveAttribute("aria-pressed", "true", {
          timeout: 10_000,
        });
        await expect(win.locator("[data-testid=settings-permission-source]")).toContainText("当前来源：你设置的");
        // 上限跟着跨过了重启：Bot 表单里那条警示依然是"已经没有"
        await closeSettings(win);
        await win.locator("[data-testid=bot-edit]").click();
        await expect(win.locator("[data-testid=bot-tier-ceiling]")).toContainText("当前上限：完全", {
          timeout: 10_000,
        });
        await expect(win.locator("[data-testid=bot-tier-cap]")).toHaveCount(0);
      } finally {
        await app.close();
      }
    }
  } finally {
    cleanup(home);
  }
});

test("坏掉的 permission.json 不会把应用拖进「完全」档", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-permission-bad-"));
  // 最危险的一种坏法：值不是三档之一。降级方向只能是"更严"，绝不能是"完全"
  writeFileSync(join(home, "permission.json"), JSON.stringify({ global: "god" }), "utf8");

  try {
    const { app, win } = await launch(home);
    try {
      await openSettings(win);
      await expect(win.locator("[data-testid=settings-permission-workspace]")).toHaveAttribute(
        "aria-pressed",
        "true",
        { timeout: 15_000 },
      );
      // 来源说"默认值"：用户能看出"我设的那个没生效"，而不是以为完全档被打开了
      await expect(win.locator("[data-testid=settings-permission-source]")).toContainText("当前来源：默认值");
      await expect(win.locator("[data-testid=settings-permission-warn]")).toHaveCount(0);
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});
