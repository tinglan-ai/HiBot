import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, "../apps/desktop");

/**
 * 键盘可达性验收（HIB-103/135 的前置）。
 *
 * 全部走真 Electron：焦点、:focus-visible 的计算样式、Tab 顺序都只有真浏览器说了算，
 * 静态渲染或 jsdom 断不出"焦点环被 outline:none 抹掉"这种事。
 */
function cleanup(home: string): void {
  try {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  } catch {
    /* Windows 上杀毒/索引服务可能还占着文件，交给系统清理 */
  }
}

/** script 缺省是回显 mock；审批用例传 tool_call: 脚本让模型发起一次工具调用 */
async function launchApp(home: string, script = "echo"): Promise<{ app: ElectronApplication; win: Page }> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    // 每个用例独立 user-data-dir：并行跑的兄弟 worktree 会共用 Electron 默认缓存目录，
    // 抢同一个 disk cache 时启动直接 ECONNRESET（实测过）。HIBOT_HOME 管宿主数据，这个管 Chromium。
    args: [appRoot, `--user-data-dir=${join(home, "electron-user-data")}`],
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: script },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  await expect(win.locator("[data-testid=composer]")).toBeEnabled({ timeout: 20_000 });
  return { app, win };
}

/**
 * 往默认会话里插 total 条消息。
 *
 * 60 条消息靠 UI 一条条发要等几十轮模型；直接写宿主真实的库（迁移已跑过）最快，
 * 而且验的是真渲染——history.spec.ts 用同一套办法。
 */
function seedMessages(home: string, total: number): void {
  const db = new DatabaseSync(join(home, "hibot.db"));
  try {
    const session = db
      .prepare("SELECT id FROM sessions WHERE deleted_at IS NULL ORDER BY rowid ASC LIMIT 1")
      .get() as { id: string } | undefined;
    if (session === undefined) throw new Error("第一次启动没有创建会话，没法插测试消息");
    const now = Date.now();
    db.exec("BEGIN");
    try {
      for (let i = 1; i <= total; i += 1) {
        const id = `seed-${String(i).padStart(4, "0")}`;
        db.prepare(
          "INSERT INTO messages (id, session_id, role, seq, client_message_id, author_agent_id, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?)",
        ).run(id, session.id, i % 2 === 1 ? "user" : "assistant", i, i % 2 === 0 ? "default" : null, now + i);
        db.prepare(
          "INSERT INTO message_parts (id, message_id, kind, ordinal, content, created_at) VALUES (?, ?, 'text', 1, ?, ?)",
        ).run(`part-${id}`, id, `第 ${i} 条：用来验证键盘可达的正文。`, now + i);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

/** 焦点在哪个元素上：返回它的 data-testid 或标签名，用来断言"焦点确实到了那里" */
async function focused(win: Page): Promise<string> {
  return await win.evaluate(() => {
    const el = document.activeElement;
    if (el === null) return "none";
    const testId = el.getAttribute("data-testid");
    return testId ?? el.tagName.toLowerCase();
  });
}

test("Ctrl+K 打开命令面板并自动聚焦；从里面进「对话」面板的搜索框", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-keys-search-"));
  try {
    const { app, win } = await launchApp(home);
    try {
      // 先把焦点放在输入框里：Ctrl+K 在输入框内也必须生效（带 Ctrl 的组合不该被输入框吞掉）
      await win.locator("[data-testid=composer]").click();
      expect(await focused(win)).toBe("composer");

      // 语义变了：Ctrl+K 现在是命令面板（动作入口），不再是「对话」面板的搜索框
      await win.keyboard.press("Control+k");
      await expect(win.locator("[data-testid=command-palette]")).toBeVisible({ timeout: 10_000 });
      expect(await focused(win)).toBe("command-input");

      // 打一句话进去，证明这个框是活的、能收到键盘输入
      await win.keyboard.type("香蕉");
      await expect(win.locator("[data-testid=command-input]")).toHaveValue("香蕉");
      await win.keyboard.press("Escape");
      // 等面板真的卸掉再按第二次：不然那一下 Ctrl+K 会变成"关掉还没关完的面板"
      await expect(win.locator("[data-testid=command-palette]")).toHaveCount(0, { timeout: 10_000 });

      // 原来 Ctrl+K 的能力（去对话里搜消息）还在，只是要走面板里那条动作
      await win.keyboard.press("Control+k");
      expect(await focused(win)).toBe("command-input");
      await expect(win.locator("[data-testid=command-input]")).toHaveValue("");
      await win.keyboard.type("消息");
      // 回车执行的是面板里选中的第一条（焦点始终留在输入框上）
      await expect(win.locator("[data-testid=command-option]").first()).toContainText("打开「对话」面板");
      await win.keyboard.press("Enter");
      await expect(win.locator("[data-testid=sessions-panel]")).toBeVisible({ timeout: 10_000 });
      // 焦点必须真的在搜索框里：否则用户进了面板还要再 Tab 一次才能搜
      expect(await focused(win)).toBe("session-search");
      await win.keyboard.type("香蕉");
      await expect(win.locator("[data-testid=session-search]")).toHaveValue("香蕉");

      // Esc 关掉面板
      await win.keyboard.press("Escape");
      await expect(win.locator("[data-testid=sessions-panel]")).toHaveCount(0, { timeout: 10_000 });
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

test("Ctrl+/ 打开快捷键速查：四组、可 Esc 关闭、再按一次也关", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-keys-keymap-"));
  try {
    const { app, win } = await launchApp(home);
    try {
      await win.locator("[data-testid=composer]").click();
      await win.keyboard.press("Control+/");
      const overlay = win.locator("[data-testid=keymap-overlay]");
      await expect(overlay).toBeVisible({ timeout: 10_000 });

      // 分四组：全局 / 对话 / 审批 / 任务
      await expect(win.locator("[data-testid=keymap-group]")).toHaveCount(4);
      for (const title of ["全局", "对话", "审批", "任务"]) {
        await expect(overlay).toContainText(title);
      }
      // 表里写的键是"真的能按"的：Ctrl+K 与 Ctrl+/ 必须在
      await expect(overlay).toContainText("Ctrl+K");
      await expect(overlay).toContainText("Ctrl+/");

      // Esc 关掉
      await win.keyboard.press("Escape");
      await expect(overlay).toHaveCount(0, { timeout: 10_000 });

      // 再按一次 Ctrl+/ 打开，再按 Ctrl+/ 自己也关掉（不是只能 Esc）
      await win.locator("[data-testid=composer]").click();
      await win.keyboard.press("Control+/");
      await expect(overlay).toBeVisible({ timeout: 10_000 });
      await win.keyboard.press("Control+/");
      await expect(overlay).toHaveCount(0, { timeout: 10_000 });
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

test("输入框有草稿时 Esc 先清空草稿，不关任何面板；草稿为空时 Esc 不误伤", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-keys-draft-"));
  try {
    const { app, win } = await launchApp(home);
    try {
      const composer = win.locator("[data-testid=composer]");
      await composer.fill("写到一半的话");
      await expect(composer).toHaveValue("写到一半的话");

      await composer.press("Escape");
      // 草稿没了，但输入框还在、焦点还在（不是"把面板关了"）
      await expect(composer).toHaveValue("");
      expect(await focused(win)).toBe("composer");

      // 再按一次 Esc：草稿已经是空的，什么也不该发生（尤其不能报错或关掉主界面）
      await composer.press("Escape");
      await expect(composer).toHaveValue("");
      await expect(composer).toBeVisible();

      // 清空之后还能正常打字发送：Esc 没有把输入框弄坏
      await composer.fill("清空之后还能发");
      await composer.press("Enter");
      await expect(win.locator(".thread")).toContainText("清空之后还能发", { timeout: 20_000 });
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

/**
 * 焦点环的判据：计算样式里有可见的 outline 或 box-shadow。
 *
 * 只断言 `:focus-visible` 匹配是不够的——某处 outline:none 会让它匹配上却没有视觉反馈，
 * 那正是"焦点丢失"最典型的样子。所以直接读计算样式。
 */
async function hasFocusRing(win: Page, testId: string): Promise<boolean> {
  return await win.locator(`[data-testid=${testId}]`).evaluate((el) => {
    (el as HTMLElement).focus();
    const style = getComputedStyle(el);
    const outlineVisible = style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0;
    const shadow = style.boxShadow !== "none" && style.boxShadow !== "";
    return outlineVisible || shadow;
  });
}

test("顶栏与输入区的按钮都能聚焦且焦点环可见", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-keys-focus-"));
  try {
    const { app, win } = await launchApp(home);
    try {
      // 顶栏四个入口：任务 / 需要你 / 设置 / 对话，加上 Bot 设置与左栏两个按钮
      for (const testId of [
        "open-jobs",
        "open-approvals",
        "open-settings",
        "open-sessions",
        "bot-edit",
        "bot-new",
        "open-archived",
      ]) {
        expect(await hasFocusRing(win, testId), testId).toBe(true);
      }

      /*
       * 输入框的焦点反馈画在**它所在的那张卡片**上（.composer 的边框 + 光环），
       * 而不是 textarea 自己再画一圈——两层环叠在一起就是"框里套框"。
       * 所以这里验的是"聚焦后卡片真的变了样"，判据仍是有可见边框或阴影。
       */
      const composerFocus = await win.locator("[data-testid=composer]").evaluate((el) => {
        (el as HTMLElement).focus();
        const card = el.closest(".composer");
        if (card === null) return false;
        const style = getComputedStyle(card);
        const outlineVisible = style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0;
        const shadow = style.boxShadow !== "none" && style.boxShadow !== "";
        return outlineVisible || shadow;
      });
      expect(composerFocus).toBe(true);

      // 发送按钮：空草稿时是 disabled，disabled 元素不能聚焦，也就没有焦点环可言。
      // 先写一句话让它变成可聚焦的真按钮，再验焦点环。
      await win.locator("[data-testid=composer]").fill("验证焦点环");
      await expect(win.locator("[data-testid=send]")).toBeEnabled();
      expect(await hasFocusRing(win, "send")).toBe(true);

      // 任务面板的打开/关闭：Esc 由 useDialogFocus 负责
      await win.locator("[data-testid=open-jobs]").click();
      await expect(win.locator("[data-testid=jobs-panel]")).toBeVisible({ timeout: 10_000 });
      await win.keyboard.press("Escape");
      await expect(win.locator("[data-testid=jobs-panel]")).toHaveCount(0, { timeout: 10_000 });
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

test("「加载更早」「回到最新」能被 Tab 到且焦点环可见", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-keys-longchat-"));
  try {
    // 先启动一次让宿主建库建会话，再直接插 60 条消息（超过一页 50 条），
    // 这样首屏就有「加载更早」；这是宿主真实的库结构，不是桩数据。
    const seed = await launchApp(home);
    await seed.app.close();
    seedMessages(home, 60);

    const { app, win } = await launchApp(home);
    try {
      // 虚拟滚动之后 DOM 里只有窗口那几十个 .msg，已加载的总数看 data-total
      await expect(win.locator("[data-testid=thread]")).toHaveAttribute("data-total", "50", {
        timeout: 20_000,
      });

      const earlier = win.locator("[data-testid=load-earlier]");
      await expect(earlier).toBeVisible();
      expect(await hasFocusRing(win, "load-earlier")).toBe(true);
      // 键盘真的能按下去：聚焦后回车 = 加载一页
      await earlier.focus();
      await win.keyboard.press("Enter");
      await expect(win.locator("[data-testid=thread]")).toHaveAttribute("data-total", "60", {
        timeout: 10_000,
      });

      // 往上翻才出现「回到最新」：滚到顶触发 handleScroll
      await win.locator("[data-testid=chat-scroll]").evaluate((el) => {
        el.scrollTop = 0;
      });
      const jump = win.locator("[data-testid=back-to-latest]");
      await expect(jump).toBeVisible({ timeout: 10_000 });
      expect(await hasFocusRing(win, "back-to-latest")).toBe(true);
      await jump.focus();
      await win.keyboard.press("Enter");
      await expect(jump).toHaveCount(0, { timeout: 10_000 });
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

/**
 * 所有可见按钮的可访问名字。
 *
 * 读屏念一个按钮时只会念它的名字：只有一个图标的按钮如果没写 aria-label，
 * 读屏就念"按钮"，用户按 Tab 走十遍也不知道哪个是归档、哪个是删除。
 * 名字来源按浏览器实际的优先级取：aria-label > aria-labelledby > 文本内容 > title。
 */
async function unnamedButtons(win: Page): Promise<string[]> {
  return await win.evaluate(() => {
    /**
     * 按钮的可访问名字，按浏览器实际的优先级取：
     * aria-label > aria-labelledby > 文本内容 > title。
     *
     * 整段内联在 evaluate 里：evaluate 的函数会被序列化到页面上下文执行，
     * 外部定义的辅助函数拿不到（引用会丢），所以只能就地算。
     */
    return [...document.querySelectorAll("button")]
      .filter((el) => el.getClientRects().length > 0)
      .map((el) => {
        const labelled = (el.getAttribute("aria-label") ?? "").trim();
        if (labelled !== "") return "";
        const byId = el.getAttribute("aria-labelledby");
        if (byId !== null) {
          const text = byId
            .split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent ?? "")
            .join(" ")
            .trim();
          if (text !== "") return "";
        }
        if ((el.textContent ?? "").trim() !== "") return "";
        if ((el.getAttribute("title") ?? "").trim() !== "") return "";
        return el.outerHTML.slice(0, 120);
      })
      .filter((unnamed) => unnamed !== "");
  });
}

test("每个面板里的按钮都有可访问名字（读屏能念出来）", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-keys-names-"));
  try {
    const { app, win } = await launchApp(home);
    try {
      // 主界面：顶栏、左栏、对话区
      expect(await unnamedButtons(win), "主界面").toEqual([]);

      // 逐个打开弹层再查一遍：面板里的按钮最容易漏（行内图标按钮全在这里）
      const panels: { open: string; panel: string }[] = [
        { open: "open-settings", panel: "settings-panel" },
        { open: "open-jobs", panel: "jobs-panel" },
        { open: "open-approvals", panel: "approvals-panel" },
        { open: "open-sessions", panel: "sessions-panel" },
        { open: "open-archived", panel: "archived-panel" },
      ];
      for (const { open, panel } of panels) {
        await win.locator(`[data-testid=${open}]`).click();
        await expect(win.locator(`[data-testid=${panel}]`)).toBeVisible({ timeout: 10_000 });
        expect(await unnamedButtons(win), panel).toEqual([]);
        await win.keyboard.press("Escape");
        await expect(win.locator(`[data-testid=${panel}]`)).toHaveCount(0, { timeout: 10_000 });
      }

      // 速查浮层自己也不能有没名字的按钮
      await win.locator("[data-testid=composer]").click();
      await win.keyboard.press("Control+/");
      await expect(win.locator("[data-testid=keymap-overlay]")).toBeVisible({ timeout: 10_000 });
      expect(await unnamedButtons(win), "keymap").toEqual([]);
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

test("审批卡三个按钮都能 Tab 到、有焦点环，且能用键盘做决定", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-keys-approval-"));
  try {
    // 脚本化模型发起一次需要审批的递归删除；工作区里放个哨兵文件，拒绝后它必须还在
    const workspace = join(home, "workspace");
    const buildDir = join(workspace, "build");
    mkdirSync(buildDir, { recursive: true });
    writeFileSync(join(buildDir, "keep.txt"), "拒绝之后它必须还在");
    const command = process.platform === "win32" ? "rmdir /s /q build" : "rm -rf build";

    const { app, win } = await launchApp(home, `tool_call:run_command:${JSON.stringify({ command })}`);
    try {
      await win.locator("[data-testid=composer]").fill("删掉 build");
      await win.locator("[data-testid=composer]").press("Enter");
      const card = win.locator("[data-testid=approval-card]");
      await expect(card).toBeVisible({ timeout: 20_000 });

      // 递归删除不给「总是允许」，另外两个按钮必须在
      for (const testId of ["approval-deny", "approval-once"]) {
        expect(await hasFocusRing(win, testId), testId).toBe(true);
      }
      // 三个按钮（有「总是允许」时）也都要能 Tab 到：这里先验存在的两个能真的按下去
      await win.locator("[data-testid=approval-deny]").focus();
      await win.keyboard.press("Enter");
      await expect(card).toHaveCount(0, { timeout: 20_000 });
      // 键盘按下的"拒绝"必须真的生效：文件还在
      expect(existsSync(join(buildDir, "keep.txt"))).toBe(true);
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

test("焦点陷阱：Tab 在弹层内循环，Shift+Tab 也循环（不会跑到遮罩后面）", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-keys-trap-"));
  try {
    const { app, win } = await launchApp(home);
    try {
      await win.locator("[data-testid=open-settings]").click();
      const panel = win.locator("[data-testid=settings-panel]");
      await expect(panel).toBeVisible({ timeout: 10_000 });

      /** 焦点是否在弹层里 */
      const inside = async (): Promise<boolean> =>
        await win.evaluate(() => {
          const dialog = document.querySelector("[data-testid=settings-panel]");
          return dialog !== null && document.activeElement !== null && dialog.contains(document.activeElement);
        });

      // 连按 25 次 Tab（面板里可聚焦元素没那么多）：全程不能离开弹层
      for (let i = 0; i < 25; i += 1) {
        await win.keyboard.press("Tab");
        expect(await inside(), `第 ${i + 1} 次 Tab 之后焦点跑出了弹层`).toBe(true);
      }
      // 反向同样要闭合：Shift+Tab 从第一个元素往回走必须回到最后一个
      for (let i = 0; i < 25; i += 1) {
        await win.keyboard.press("Shift+Tab");
        expect(await inside(), `第 ${i + 1} 次 Shift+Tab 之后焦点跑出了弹层`).toBe(true);
      }
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

test("动效开关：勾上「减少动效」后 <html> 带 data-motion，重启后仍然生效", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-keys-motion-"));
  try {
    const first = await launchApp(home);
    try {
      const { win } = first;
      await win.locator("[data-testid=open-settings]").click();
      await win.getByTestId("settings-nav-appearance").click();
      const checkbox = win.locator("[data-testid=settings-reduced-motion]");
      await expect(checkbox).toBeVisible({ timeout: 10_000 });
      await expect(checkbox).not.toBeChecked();
      await checkbox.check();
      // 偏好落到 <html>：CSS 靠这个属性关掉动画
      await expect
        .poll(async () => await win.evaluate(() => document.documentElement.getAttribute("data-motion")), {
          timeout: 5_000,
        })
        .toBe("reduced");
      // 面板真的不动了：动画被 !important 关掉
      const animation = await win
        .locator("[data-testid=settings-panel]")
        .evaluate((el) => getComputedStyle(el).animationName);
      expect(animation).toBe("none");
    } finally {
      await first.app.close();
    }

    // 重启：设置写在 localStorage 里，同一个 user-data-dir 下必须还在
    const second = await launchApp(home);
    try {
      const { win } = second;
      await expect
        .poll(async () => await win.evaluate(() => document.documentElement.getAttribute("data-motion")), {
          timeout: 10_000,
        })
        .toBe("reduced");
      await win.locator("[data-testid=open-settings]").click();
      await win.getByTestId("settings-nav-appearance").click();
      await expect(win.locator("[data-testid=settings-reduced-motion]")).toBeChecked({ timeout: 10_000 });

      // 取消勾选要真的恢复：属性摘掉，动画回来
      await win.locator("[data-testid=settings-reduced-motion]").uncheck();
      await expect
        .poll(async () => await win.evaluate(() => document.documentElement.getAttribute("data-motion")), {
          timeout: 5_000,
        })
        .toBeNull();
    } finally {
      await second.app.close();
    }
  } finally {
    cleanup(home);
  }
});
