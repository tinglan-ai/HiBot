import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SHOT_DIR = resolve(__dirname, "../.tmp");

/**
 * 卡片可读性的收口验收：措辞、发起人、长输出折叠。
 *
 * 这三件事都只在"真渲染出来"之后才成立——多一行字把按钮挤到看不见、
 * 折叠把行数算错、标题少了个空格，单测都看不见。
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
      workspace: join(home, "workspace"),
      async say(text: string): Promise<void> {
        await win.locator("[data-testid=composer]").fill(text);
        await win.locator("[data-testid=composer]").press("Enter");
      },
      async screenshot(name: string): Promise<void> {
        mkdirSync(SHOT_DIR, { recursive: true });
        await win.screenshot({ path: join(SHOT_DIR, name) });
      },
      async close(): Promise<void> {
        await app.close();
        cleanup(home);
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

const script = (tool: string, args: Record<string, unknown>): string =>
  `tool_call:${tool}:${JSON.stringify(args)}`;

/**
 * 截图前关掉动画。
 *
 * 无头 Electron 里 CSS 动画会停在第一帧，而弹层（.settings）的入场动画正是从 opacity:0 开始，
 * 于是 Playwright 说"可见"、截图上是空的。断言不看截图所以不受影响，但截图得能当证据看。
 */
async function freezeAnimations(win: Page): Promise<void> {
  await win.addStyleTag({
    content: "*,*::before,*::after{animation:none !important;transition:none !important}",
  });
}

test("审批卡：理由是人话（不出现 delete_path），并写明由哪只 Bot 发起", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-polish-approval-"));
  const session = await openApp(script("delete_path", { path: "keep.txt" }), home);
  try {
    const { win } = session;
    await session.say("删掉 keep.txt");

    const card = win.locator("[data-testid=approval-card]");
    await expect(card).toBeVisible({ timeout: 20_000 });

    // 理由：指出要删哪一个 + 后果。模板化的人话，不是「delete_path 会删掉东西」这种黑话
    const reason = card.locator(".approval__reason");
    await expect(reason).toHaveText("要删除 keep.txt，无法撤销");
    await expect(reason).not.toContainText("delete_path");
    // 同一张卡上的标题仍然用人话动词（这条由 protocol 的共享词表产出）
    await expect(card.locator(".approval__desc")).toHaveText("删除 · keep.txt");

    /*
     * 发起人：会话底部这张卡的事件帧里没有 agentName，所以这一行要去审批中心看——
     * 那里是宿主 DTO，一直带 agentName（群聊里同一会话有多只 Bot，靠它认人）。
     */
    await win.locator("[data-testid=open-approvals]").click();
    const pendingCard = win.locator("[data-testid=pending-card]");
    await expect(pendingCard).toBeVisible({ timeout: 10_000 });
    await expect(win.locator("[data-testid=pending-author]")).toHaveText("由「HiBot」发起");
    // 发起人是"认人"的一行：中性灰，不能比标题(+描述)更抢眼
    const [authorColor, descColor] = await Promise.all([
      win.evaluate(() => {
        const el = document.querySelector<HTMLElement>("[data-testid=pending-author]");
        if (!el) throw new Error("发起人那行没渲染出来");
        return getComputedStyle(el).color;
      }),
      win.evaluate(() => {
        const el = document.querySelector<HTMLElement>("[data-testid=pending-card] .approval__desc");
        if (!el) throw new Error("描述没渲染出来");
        return getComputedStyle(el).color;
      }),
    ]);
    expect(authorColor).not.toBe(descColor);

    await freezeAnimations(win);
    await session.screenshot("cards-polish-approval.png");
    await win.locator("[data-testid=pending-deny]").first().click();
    await expect(win.locator("[data-testid=pending-item]")).toHaveCount(0, { timeout: 20_000 });
  } finally {
    await session.close();
  }
});

test("工具卡：输出超过 30 行默认只给前 20 行，展开后行数变多、能收起", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-polish-fold-"));
  // 40 行、每行一个字符：read_file 会带行号，内容超过 200 字就会被宿主编成「40 行输出」，
  // 所以这里刻意让原文足够短——要验的是折叠，不是宿主的摘要策略
  const file = "long.txt";
  const session = await openApp(script("read_file", { path: file }), home);
  try {
    const { win } = session;
    mkdirSync(session.workspace, { recursive: true });
    writeFileSync(join(session.workspace, file), Array.from({ length: 40 }, () => "a").join("\n"), "utf8");

    await session.say("读一下 long.txt");
    const card = win.locator("[data-testid=tool-card]");
    await expect(card.locator(".tool__status")).toHaveText("完成", { timeout: 20_000 });

    const toggle = card.locator("[data-testid=tool-output-toggle]");
    await expect(toggle).toHaveText("展开全部（共 40 行）");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    // 折叠是"看得见的前 20 行"，不是把整段塞进一个更小的滚动区：
    // 量 <pre> 里的文本行数、滚动高度，以及它自己还有没有内部滚动条
    const measure = async (): Promise<{ lines: number; scrollHeight: number; innerOverflow: number }> =>
      card.locator(".tool__summary").evaluate((el) => ({
        lines: (el.textContent ?? "").split("\n").length,
        scrollHeight: el.scrollHeight,
        innerOverflow: el.scrollHeight - el.clientHeight,
      }));

    const folded = await measure();
    expect(folded.lines).toBe(20);
    // 说的是 20 行就得真的看到 20 行；叠一层内部滚动等于说一套做一套
    expect(folded.innerOverflow).toBe(0);

    await freezeAnimations(win);
    await session.screenshot("cards-polish-fold.png");

    await toggle.click();
    await expect(toggle).toHaveText("收起");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const expanded = await measure();
    expect(expanded.lines).toBe(40);
    expect(expanded.scrollHeight).toBeGreaterThan(folded.scrollHeight);
    await session.screenshot("cards-polish-fold-open.png");

    await toggle.click();
    await expect(toggle).toHaveText("展开全部（共 40 行）");
    expect((await measure()).lines).toBe(20);
  } finally {
    await session.close();
  }
});

test("工具卡标题逐字不变：命令类仍是「运行命令 · <命令>」", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-polish-title-"));
  const command = "echo hibot-polish";
  const session = await openApp(script("run_command", { command }), home);
  try {
    const { win } = session;
    await session.say("跑个 echo");

    const card = win.locator("[data-testid=tool-card]");
    await expect(card.locator(".tool__status")).toHaveText("完成", { timeout: 20_000 });
    // 词表从 protocol 借过来之后，标题必须一个字符都没变（143 条 E2E 里还有别的卡片断言）
    await expect(card.locator(".tool__title")).toHaveText(`运行命令 · ${command}`);
    await expect(card).toHaveAttribute("data-tool-kind", "command");
  } finally {
    await session.close();
  }
});
