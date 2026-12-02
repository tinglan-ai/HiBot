import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * G7：审批「本任务内允许」真进程验收。
 *
 * 三件事必须同时成立，否则这个按钮就是错的：
 * 1. 同一回合里第二次同参数调用**不再弹**（否则按钮没意义）；
 * 2. 回合结束后**重新弹**（否则「本任务内」变成了永久授权，这是本轮最高风险）；
 * 3. `GET /v1/grants` 里**看不到**这条授权（run 作用域随回合消失，列出来只会闪一下）。
 *
 * 关于「新回合」为什么用重启实现：
 * `createScriptedToolProvider` 的脚本步骤会在**同一个回合内**被连续消费完（模型连续调工具
 * 直到回文本），之后永远只回文本——所以同一进程里第二个回合造不出工具调用。这不是产品
 * 限制，是测试替身的限制。用**同一个 HIBOT_HOME** 重启后再发一句，等价于「回合结束后又
 * 来了一轮」：runId 是新的，库里的 run 作用域行也必须已经不在，于是必须重新问。
 * 这一条同时把「重启进程后也查不到」的 G5 口径一起验了。
 *
 * 命令选 `git reset --hard`：它命中 `cmd.destructive` → `grantScope = "command_text"`，
 * 是**非空 grantScope** 才会出现「本任务内允许」的那一档；递归删除那档是 null，不适用。
 */

/** 命中 cmd.destructive（非空 grantScope），审批卡才会给「本任务内允许」 */
const DESTRUCTIVE_COMMAND = "git reset --hard";

/** 一条脚本行 = 一次工具调用；多行 = 同一回合内连续调几次 */
const toolCallScript = (times: number): string =>
  Array.from({ length: times }, () => `tool_call:run_command:${JSON.stringify({ command: DESTRUCTIVE_COMMAND })}`).join("\n");

interface Bridge {
  origin: string;
  token: string;
}

interface Session {
  win: Page;
  base: Bridge;
  close(): Promise<void>;
}

/** 起一台真 Electron：D2 的临时 HIBOT_HOME + electronArgs(home)，不碰 %USERPROFILE%/.hibot */
async function launch(home: string, script: string): Promise<Session> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app: ElectronApplication = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, HIBOT_MOCK_SCRIPT: script },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
  const base = await win.evaluate(() => ({ origin: window.hibot.origin, token: window.hibot.token }));
  return {
    win,
    base,
    async close(): Promise<void> {
      await app.close();
    },
  };
}

/** 长期授权列表：run 作用域的条目不该出现在这里 */
async function listedGrants(base: Bridge): Promise<Array<{ fingerprint: string }>> {
  const res = await fetch(`${base.origin}/v1/grants`, { headers: { authorization: `Bearer ${base.token}` } });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { grants: Array<{ fingerprint: string }> };
  return body.grants;
}

function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
  }
}

test("本任务内允许：同回合第二次不再弹、回合结束新回合重新弹、授权不进 /v1/grants", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-task-scope-"));

  try {
    // ---------- 第一段：同一回合内连调两次 ----------
    const first = await launch(home, toolCallScript(2));
    try {
      const { win } = first;
      await win.locator("[data-testid=composer]").fill("把工作区重置一下，需要两次");
      await win.locator("[data-testid=composer]").press("Enter");

      // 第一次调用：必须问，而且这一档要有「本任务内允许」
      const card = win.locator("[data-testid=approval-card]");
      await expect(card).toBeVisible({ timeout: 20_000 });
      await expect(card).toContainText(DESTRUCTIVE_COMMAND);
      const taskButton = card.locator("[data-testid=approval-task]");
      await expect(taskButton).toBeVisible();
      await expect(taskButton).toHaveText("本任务内允许");
      await expect(taskButton).toHaveAttribute("title", "任务结束后失效");

      await taskButton.click();

      // 第二次同参数调用不再弹：两张工具卡都在，审批卡已经清零，回合以助手文本收尾。
      // 若第二次又问了，回合会挂起，就不会出现收尾文本、审批卡也不会是 0。
      await expect(win.locator("[data-testid=tool-card]")).toHaveCount(2, { timeout: 30_000 });
      await expect(win.locator("[data-testid=bot-text]").last()).toContainText("操作处理完成", { timeout: 30_000 });
      await expect(card).toHaveCount(0, { timeout: 20_000 });

      // run 作用域授权不该出现在长期授权列表里
      expect(await listedGrants(first.base)).toEqual([]);
    } finally {
      await first.close();
    }

    // ---------- 第二段：同一个库，新回合（新进程）必须重新问 ----------
    const second = await launch(home, toolCallScript(1));
    try {
      const { win } = second;
      await win.locator("[data-testid=composer]").fill("再来一次同样的重置");
      await win.locator("[data-testid=composer]").press("Enter");

      // 重新弹：这就是「本任务内」没有退化成永久授权的那一条
      const card = win.locator("[data-testid=approval-card]");
      await expect(card).toBeVisible({ timeout: 20_000 });
      await expect(card).toContainText(DESTRUCTIVE_COMMAND);
      await expect(card.locator("[data-testid=approval-task]")).toBeVisible();
      await expect(card.locator("[data-testid=approval-once]")).toBeVisible();

      // 仍然没有任何长期授权被写进去
      expect(await listedGrants(second.base)).toEqual([]);
    } finally {
      await second.close();
    }
  } finally {
    cleanup(home);
  }
});
