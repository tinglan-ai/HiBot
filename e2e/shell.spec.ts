import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * 外壳的视觉约定验收（M2-HIB-114）：顶栏高度、左栏当前项的色条、状态胶囊的文案。
 *
 * 这三条都"改回去也不会报错"——没有断言的话，下一次调间距就会把刚分出来的层次抹平。
 * 所以钉的是区间和"存在 / 不存在"，不钉死像素：设计侧再挪 4px 不该让用例变红，
 * 层次被砸掉才该红。
 */
async function openApp() {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-shell-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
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
    await app.close().catch(() => {});
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
    throw error;
  }
}

test("顶栏：52px 上下的高度，品牌与当前 Bot 都在左侧", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    // 读计算样式而不是某个常量：48~64 都在设计可接受范围，掉回 44 就说明有人改回去了
    const height = await win
      .locator(".topbar")
      .evaluate((el) => Number.parseFloat(getComputedStyle(el).height));
    expect(height).toBeGreaterThanOrEqual(48);
    expect(height).toBeLessThanOrEqual(64);

    await expect(win.locator(".topbar .brand")).toHaveText("HiBot");
    // 当前 Bot 是药丸按钮，且在左半边：它和品牌同属"我是谁"，不该漂到右端去
    expect(await win.locator(".topbar__left [data-testid=current-bot]").count()).toBe(1);
    const box = await win.locator(".topbar__left [data-testid=bot-edit]").boundingBox();
    expect(box).not.toBeNull();
    if (box !== null) expect(box.height).toBeLessThanOrEqual(32);

    // 留两张对照图给设计侧：无头窗口里动画不推进（见 shot.spec），先关掉动效
    await win.addStyleTag({
      content: "*,*::before,*::after{animation:none!important;transition:none!important}",
    });
    await win.screenshot({ path: resolve(__dirname, "../.tmp/shell-topbar-light.png") });
    await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await win.waitForTimeout(200);
    await win.screenshot({ path: resolve(__dirname, "../.tmp/shell-topbar-dark.png") });
  } finally {
    await session.close();
  }
});

test("左栏：当前 Bot 有品牌色竖条，其他行没有", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    // 开箱只有一个 Bot，"非当前行"根本不存在——先建一个，切过去之后它才是当前项
    await win.locator("[data-testid=bot-new]").click();
    await expect(win.locator("[data-testid=bot-form]")).toBeVisible();
    await win.locator("[data-testid=bot-name]").fill("小周");
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=bot-item]")).toHaveCount(2, { timeout: 10_000 });

    const rows = await win.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("[data-testid=bot-item]")].map((el) => {
        const bar = getComputedStyle(el, "::before");
        return {
          active: el.classList.contains("bot-item--active"),
          // 竖条两种实现都认：真的 border-left，或者压在左沿的伪元素
          width: Math.max(
            Number.parseFloat(getComputedStyle(el).borderLeftWidth) || 0,
            bar.content === "none" ? 0 : Number.parseFloat(bar.width) || 0,
          ),
        };
      }),
    );

    const active = rows.filter((row) => row.active);
    const rest = rows.filter((row) => !row.active);
    expect(active).toHaveLength(1);
    expect(rest.length).toBeGreaterThan(0);
    expect(active[0]?.width ?? 0).toBeGreaterThanOrEqual(3);
    for (const row of rest) expect(row.width).toBe(0);
  } finally {
    await session.close();
  }
});

test("状态胶囊：连上只留一个点，未连接必须把话说出来", async () => {
  const session = await openApp();
  try {
    const { win } = session;
    const probe = await win.evaluate(() => {
      const online = document.querySelector<HTMLElement>(".pill");
      if (online === null) return null;
      // 真断线造不出来（宿主跑在主进程里，E2E 够不到），于是把未连接态的 class
      // 套到同一段 CSS 上量一次：它必须把文字放回来。状态不能只靠颜色表达。
      const onlineProbe = online.cloneNode(true) as HTMLElement;
      onlineProbe.style.cssText = "position: fixed; left: -10000px; top: 0;";
      document.body.append(onlineProbe);
      const offline = document.createElement("span");
      offline.className = "pill pill--bad";
      offline.textContent = "未连接";
      online.parentElement?.append(offline);
      const measured = {
        onlineText: online.textContent?.trim() ?? "",
        onlineWidth: onlineProbe.getBoundingClientRect().width,
        offlineText: offline.textContent?.trim() ?? "",
        offlineWidth: offline.getBoundingClientRect().width,
        offlineFontSize: Number.parseFloat(getComputedStyle(offline).fontSize),
      };
      onlineProbe.remove();
      offline.remove();
      return measured;
    });

    expect(probe).not.toBeNull();
    if (probe === null) return;
    // 在线：文字还在 DOM 里（读屏仍念得到"已连接"），但视觉上只剩一个点
    expect(probe.onlineText).toBe("已连接");
    expect(probe.onlineWidth).toBeLessThanOrEqual(30);
    // 未连接：红点旁边必须有字，且字真的参与排版（不是同一套"缩成 0"）
    expect(probe.offlineText).toBe("未连接");
    expect(probe.offlineFontSize).toBeGreaterThanOrEqual(11);
    expect(probe.offlineWidth).toBeGreaterThanOrEqual(48);
  } finally {
    await session.close();
  }
});
