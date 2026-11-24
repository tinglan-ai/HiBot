import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 「从模板开始」的真机验收。
 *
 * 要证的只有三件事：点一下**真的**把名字和人格填进草稿、点了不点保存就**不会**多出一只 Bot、
 * 保存后左栏看得见、重开还在。人格不看摘要而看原始 Markdown：摘要是截断过的，
 * 那截断后看着一样的两段，用户真拿去用会以为是另一份。
 */

function launch(home: string): Promise<ElectronApplication> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  return electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: "echo" },
  });
}

async function openWindow(app: ElectronApplication) {
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
  return win;
}

/** Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败 */
function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    /* 交给系统清理 */
  }
}

test("点模板填草稿：名字人格一起进来，保存后左栏可见、重开还在", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-presets-"));
  try {
    {
      const app = await launch(home);
      try {
        const win = await openWindow(app);
        await win.locator("[data-testid=bot-new]").click();

        // 六张卡一个不少（只数格子里的，别把状态条上的 testid 也算进来）
        await expect(win.locator("[data-testid=bot-preset-strip]")).toBeVisible();
        await expect(
          win.locator("[data-testid=bot-preset-strip] [data-testid^=bot-preset-]"),
        ).toHaveCount(6);

        await win.locator("[data-testid=bot-preset-weekly]").click();
        await expect(win.locator("[data-testid=bot-name]")).toHaveValue("周报助手");
        await expect(win.locator("[data-testid=bot-preset-note]")).toContainText("已填入模板");

        // 只是草稿：还没点保存，左栏不会凭空多一个
        await expect(win.locator("[data-testid=bot-item]")).toHaveCount(1);

        // 头像也跟着模板换（数据里那半个字段不是摆设）
        await expect(win.locator("[data-testid=avatar-preset-object-chart]")).toHaveAttribute(
          "aria-pressed",
          "true",
        );

        // 人格真的进了输入框：切到原始 Markdown 看原文
        await win.locator("[data-testid=persona-view-markdown]").click();
        await expect(win.locator("[data-testid=bot-persona]")).toHaveValue(/你负责把我这一周的零散产出/);

        await win.locator("[data-testid=bot-save]").click();
        await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);
        await expect(win.locator("[data-testid=bot-item]")).toHaveCount(2);
        await expect(win.locator("[data-testid=bot-item]").filter({ hasText: "周报助手" })).toHaveCount(1);
      } finally {
        await app.close();
      }
    }
    {
      // 重开：左栏还有它，人格也还是模板那一份
      const app = await launch(home);
      try {
        const win = await openWindow(app);
        await expect(win.locator("[data-testid=bot-item]")).toHaveCount(2, { timeout: 20_000 });
        await win.locator("[data-testid=bot-item]").filter({ hasText: "周报助手" }).click();
        await win.locator("[data-testid=bot-edit]").click();
        await win.locator("[data-testid=persona-view-markdown]").click();
        await expect(win.locator("[data-testid=bot-persona]")).toHaveValue(/你负责把我这一周的零散产出/);
      } finally {
        await app.close();
      }
    }
  } finally {
    cleanup(home);
  }
});

test("已经敲了字也照样覆盖，但能给撤销还回去", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-presets-undo-"));
  try {
    const app = await launch(home);
    try {
      const win = await openWindow(app);
      await win.locator("[data-testid=bot-new]").click();
      await win.locator("[data-testid=bot-name]").fill("小周");
      await win.locator("[data-testid=persona-view-markdown]").click();
      await win.locator("[data-testid=bot-persona]").fill("要简洁。");

      await win.locator("[data-testid=bot-preset-review]").click();
      await expect(win.locator("[data-testid=bot-name]")).toHaveValue("代码审查");
      await expect(win.locator("[data-testid=bot-persona]")).toHaveValue(/技术搭档/);
      await expect(win.locator("[data-testid=bot-preset-undo]")).toBeVisible();

      await win.locator("[data-testid=bot-preset-undo]").click();
      await expect(win.locator("[data-testid=bot-name]")).toHaveValue("小周");
      await expect(win.locator("[data-testid=bot-persona]")).toHaveValue("要简洁。");
      // 撤销只能用一次：再点一下没有东西可还原，按钮就该收起来
      await expect(win.locator("[data-testid=bot-preset-undo]")).toHaveCount(0);
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});
