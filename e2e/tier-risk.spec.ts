import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test } from "@playwright/test";
import { electronArgs } from "./launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SHOT_DIR = resolve(__dirname, "../.tmp");

/**
 * 档位与高风险的"不再撒谎"验收（上一轮记下的缺陷 2 与 3）。
 *
 * 两件事必须在真机上过一遍，而不是只在单测里对字符串：
 *   1. 审批卡标题统一成「动作 · 目标」，危险命令才带「高风险」——红标一旦等于噪声，
 *      用户学会的就是忽略它，真正该看一眼的那次反而被漏掉。
 *   2. Bot 设置里选了高于宿主上限的档位时，界面当场说清"它不会生效"。
 *      档位只能收紧不能放大（effectiveTier 取更严者），以前界面一个字都不提。
 *
 * 为什么这里没有"普通命令（echo hi）的审批卡不带红标"那一条：
 * 默认（工作区）档下 `echo hi` **根本不会弹审批**——decide() 只在路径越界（且完全档）、
 * 递归删除、破坏性命令、密钥/系统目录时才 ask，而全局档位在真机上没法从界面改。
 * 所以那句断言没法在 Electron 里造出来，它在 packages/host/test/turn.spec.ts
 * （完全档 + 工作区外 cwd）与 approval-info.spec.ts（命令分级表）里守着。
 */
async function openApp(script: string, home: string) {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: script },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
    await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
    return {
      win,
      async say(text: string): Promise<void> {
        await win.locator("[data-testid=composer]").fill(text);
        await win.locator("[data-testid=composer]").press("Enter");
      },
      async close(): Promise<void> {
        await app.close();
        cleanup(home);
      },
      async screenshot(name: string): Promise<void> {
        mkdirSync(SHOT_DIR, { recursive: true });
        await win.screenshot({ path: join(SHOT_DIR, name) });
      },
    };
  } catch (error) {
    await app.close().catch(() => undefined);
    cleanup(home);
    throw error;
  }
}

/** Windows 上退出后临时目录可能还被占着，别让收尾把通过的用例判红 */
function cleanup(home: string): void {
  try {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  } catch {
    /* 交给系统清理 */
  }
}

/** 两个平台都能命中 decide() 的递归删除规则，而且真的能跑 */
const RECURSIVE_DELETE = process.platform === "win32" ? "rmdir /s /q build" : "rm -rf build";

test("审批卡标题是「动作 · 目标」，危险命令才带高风险", async () => {
  test.setTimeout(180_000);

  // ——第一段：危险命令（递归删除）→ 标题用共享词表，且必须标红——
  const dangerHome = mkdtempSync(join(tmpdir(), "hibot-e2e-tier-danger-"));
  const danger = await openApp(`tool_call:run_command:${JSON.stringify({ command: RECURSIVE_DELETE })}`, dangerHome);
  try {
    const { win } = danger;
    await danger.say("删掉 build");
    const card = win.locator("[data-testid=approval-card]");
    await expect(card).toBeVisible({ timeout: 20_000 });

    // 标题统一成「动作 · 目标」：和聊天里工具卡是同一句话，不再是"运行命令：xxx"或工具名裸奔
    const desc = card.locator(".approval__desc");
    await expect(desc).toHaveText(`运行命令 · ${RECURSIVE_DELETE}`);
    await expect(desc).not.toContainText("运行命令：");

    // 递归删除是不可撤销的，红标必须在
    await expect(card).toHaveClass(/approval--high/);
    await expect(card.locator("[data-testid=approval-high-risk]")).toHaveText("高风险");
    const bar = await card.evaluate((el) => parseFloat(getComputedStyle(el).borderLeftWidth));
    expect(bar).toBeGreaterThan(1);

    await danger.screenshot("tier-risk-danger.png");
    await card.locator("[data-testid=approval-deny]").click();
    await expect(card).toHaveCount(0, { timeout: 20_000 });
  } finally {
    await danger.close();
  }

  /*
   * ——第二段：删除路径 → 标题「删除 · keep.txt」——
   *
   * 以前的写法是 `delete_path：keep.txt`：把内部工具名直接糊给用户，
   * 而同一件事在聊天流里的工具卡上叫「删除」。一条信息两个名字，用户得先学两套黑话。
   */
  const delHome = mkdtempSync(join(tmpdir(), "hibot-e2e-tier-delete-"));
  const del = await openApp(`tool_call:delete_path:${JSON.stringify({ path: "keep.txt" })}`, delHome);
  try {
    const { win } = del;
    await del.say("删掉 keep.txt");
    const card = win.locator("[data-testid=approval-card]");
    await expect(card).toBeVisible({ timeout: 20_000 });

    const desc = card.locator(".approval__desc");
    await expect(desc).toHaveText("删除 · keep.txt");
    // 不能退回旧格式：工具名不该出现在给人看的那一行
    await expect(desc).not.toContainText("delete_path");
    // 删除路径永远高风险（这一档的判定没动）
    await expect(card.locator("[data-testid=approval-high-risk]")).toHaveText("高风险");

    await del.screenshot("tier-risk-delete.png");
    await card.locator("[data-testid=approval-deny]").click();
    await expect(card).toHaveCount(0, { timeout: 20_000 });
  } finally {
    await del.close();
  }
});

test("Bot 表单说清档位上限：选高于上限的档当场告诉它不会生效", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-tier-cap-"));
  const session = await openApp("echo", home);
  try {
    const { win } = session;
    await win.locator("[data-testid=bot-edit]").click();
    await expect(win.locator("[data-testid=bot-form]")).toBeVisible({ timeout: 10_000 });

    /*
     * HIBOT_HEADLESS 下窗口从不 show()，Chromium 的动画时钟不往前走：
     * 档位切换那条 120ms 的 background 过渡会**永远停在第一帧**，
     * 于是截图和 computed style 里都还是"上一个选中态"（踩过一次，差点当成 CSS 选错元素）。
     * 这里把这条过渡关掉，量到的才是终态；产品行为不变，只是补偿测试环境。
     */
    await win.addStyleTag({ content: ".bot-tier__option { transition: none !important; }" });

    // 上限来自宿主的全局档位（默认就是工作区）：这一行是"界面不再撒谎"的位置
    const ceiling = win.locator("[data-testid=bot-tier-ceiling]");
    await expect(ceiling).toBeVisible({ timeout: 10_000 });
    await expect(ceiling).toHaveText(/当前上限：工作区/);

    // 上限这一行要在三选一的正下方：用户刚读完每档的代价，紧接着就是"再多也没用"
    const layout = await win.evaluate(() => {
      const group = document.querySelector<HTMLElement>("[data-testid=bot-tier]");
      const line = document.querySelector<HTMLElement>("[data-testid=bot-tier-ceiling]");
      if (!group || !line) throw new Error("档位组或上限提示没渲染出来");
      return { groupBottom: group.getBoundingClientRect().bottom, lineTop: line.getBoundingClientRect().top };
    });
    expect(layout.lineTop).toBeGreaterThanOrEqual(layout.groupBottom);

    // 选「完全」：不禁止（用户仍要能表达意图），但必须当场说清代价
    await win.locator("[data-testid=bot-tier-full]").click();
    await expect(win.locator("[data-testid=bot-tier-full]")).toBeEnabled();
    await expect(win.locator("[data-testid=bot-tier-full]")).toHaveAttribute("aria-pressed", "true");
    const cap = win.locator("[data-testid=bot-tier-cap]");
    await expect(cap).toBeVisible();
    await expect(cap).toHaveText(/选它不会生效/);
    await expect(cap).toHaveText(/工作区/);

    // 颜色不是唯一的信息载体：这句话本身就把结论说了（看不见红色也读得懂）
    await expect(cap).toHaveText(/宿主上限是「工作区」/);

    await session.screenshot("tier-risk-cap-light.png");
    await win.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    // 警告底色走语义 token：暗色下换的是值，不是另一条规则
    const darkBg = await cap.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(darkBg).not.toBe("rgba(0, 0, 0, 0)");
    await session.screenshot("tier-risk-cap-dark.png");
    await win.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

    // 存下去：档位真的落了库，但界面仍然把"不会生效"说清楚（重开表单验证）
    await win.locator("[data-testid=bot-save]").click();
    await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0, { timeout: 10_000 });
    await win.locator("[data-testid=bot-edit]").click();
    await expect(win.locator("[data-testid=bot-tier-full]")).toHaveAttribute("aria-pressed", "true", {
      timeout: 10_000,
    });
    await expect(win.locator("[data-testid=bot-tier-cap]")).toHaveText(/选它不会生效/);

    // 选回工作区：警告消失——它不是装饰，跟着选择走
    await win.locator("[data-testid=bot-tier-workspace]").click();
    await expect(win.locator("[data-testid=bot-tier-cap]")).toHaveCount(0);
    await expect(ceiling).toHaveText(/当前上限：工作区/);
  } finally {
    await session.close();
  }
});

test("默认档位下普通命令不弹审批：红标不可能落在 echo 头上", async () => {
  test.setTimeout(120_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-tier-plain-"));
  const session = await openApp(`tool_call:run_command:${JSON.stringify({ command: "echo hi" })}`, home);
  try {
    const { win } = session;
    await session.say("打个招呼");

    // 普通命令直接执行：没有审批卡，也就没有红标可标
    const tool = win.locator("[data-testid=tool-card]");
    await expect(tool).toHaveClass(/tool--ok/, { timeout: 20_000 });
    await expect(tool.locator(".tool__title")).toHaveText(/运行命令\s*·\s*echo hi/);
    await expect(win.locator("[data-testid=approval-card]")).toHaveCount(0);

    await session.screenshot("tier-risk-plain.png");
  } finally {
    await session.close();
  }
});
