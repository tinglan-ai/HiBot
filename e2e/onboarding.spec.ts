import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 启动向导（HIB-053）与空态/错误态（HIB-052）的真机验收。
 *
 * 为什么必须真 Electron：向导的三条验收里有两条只有真应用才验得出来——
 * 「中途关掉应用再打开」要的是真的进程重启 + 真的 localStorage 落盘，
 * 「二次启动直接进主界面」要的是真的宿主数据目录。渲染器单测能验纯函数，
 * 验不了这两件事。
 */

/** 假网关：说 OpenAI 协议的真 HTTP 服务。测试连接打的是 /models，聊天走 SSE */
async function startGateway(reply: string) {
  const server = createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      `data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
        "data: [DONE]\n\n",
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("假网关没起来");
  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    close: (): Promise<void> => new Promise((done) => server.close(() => done())),
  };
}

/**
 * 启动应用。
 *
 * extraEnv 只用来开测试开关（HIBOT_FAIL_AGENTS）与 mock 脚本；
 * 走向导的那几条**故意不设** HIBOT_MOCK_SCRIPT：要的就是"用户自己配网关"这条真实路径。
 */
async function launch(home: string, extraEnv: Record<string, string> = {}): Promise<ElectronApplication> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  return electron.launch({
    // 必须用 electronArgs：它负责 --user-data-dir 隔离，绕过会和其他实例抢 Chromium 缓存
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home, ...extraEnv },
  });
}

async function firstWindow(app: ElectronApplication): Promise<Page> {
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  return win;
}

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

/** 第一步：填网关并测通。测通之前「下一步」必须是灰的——这是那条硬规则本身 */
async function fillModelStep(win: Page, baseURL: string): Promise<void> {
  await expect(win.locator("[data-testid=onboarding-step-1]")).toHaveAttribute("aria-current", "step");
  // 测通之前不能下一步
  await expect(win.locator("[data-testid=onboarding-next]")).toBeDisabled();

  await win.locator("[data-testid=onboarding-baseurl]").fill(baseURL);
  await win.locator("[data-testid=onboarding-model]").fill("test-model");
  await win.locator("[data-testid=onboarding-apikey]").fill("sk-onboard-9999");

  // 密钥输入框不回显：type=password，且界面上任何地方都不出现明文
  await expect(win.locator("[data-testid=onboarding-apikey]")).toHaveAttribute("type", "password");
  await expect(win.locator("[data-testid=onboarding]")).not.toContainText("sk-onboard-9999");

  await win.locator("[data-testid=onboarding-test]").click();
  await expect(win.locator("[data-testid=onboarding-test-status]")).toContainText("连上了", {
    timeout: 15_000,
  });
  // 保存之后只显示尾号
  await expect(win.locator("[data-testid=onboarding-key]")).toContainText("9999");
  // 输入框被清空：明文不留在界面上
  await expect(win.locator("[data-testid=onboarding-apikey]")).toHaveValue("");

  await expect(win.locator("[data-testid=onboarding-next]")).toBeEnabled();
  await win.locator("[data-testid=onboarding-next]").click();
}

test("首次启动走完三步，二次启动直接进主界面", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-onboard-"));
  const gateway = await startGateway("向导里的第一句话");

  try {
    {
      const app = await launch(home);
      try {
        const win = await firstWindow(app);
        // 首次启动：没配模型 → 向导自己弹出来
        await expect(win.locator("[data-testid=onboarding]")).toBeVisible({ timeout: 20_000 });

        // 第一步：接上模型
        await fillModelStep(win, gateway.baseURL);

        // 第二步：认识第一位同事（就地配置宿主自带的默认 Bot，不再多建一只）
        await expect(win.locator("[data-testid=onboarding-step-2]")).toHaveAttribute("aria-current", "step");
        await expect(win.locator("[data-testid=onboarding-bot-name]")).toHaveValue("HiBot");
        await win.locator("[data-testid=onboarding-bot-name]").fill("小周");
        await win.locator("[data-testid=onboarding-avatar-animal-fox]").click();
        await win.locator("[data-testid=onboarding-persona-技术]").click();
        await expect(win.locator("[data-testid=onboarding-persona]")).toHaveValue(/技术搭档/);
        await win.locator("[data-testid=onboarding-create-bot]").click();

        // 第三步：试一句话。点了真的发出去，然后进主界面
        await expect(win.locator("[data-testid=onboarding-step-3]")).toHaveAttribute("aria-current", "step");
        await win.locator("[data-testid=onboarding-example]").click();

        // 向导收起，回复在主界面里流式出现（证明那句话真的走了整条链路）
        await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0, { timeout: 20_000 });
        await expect(win.locator("[data-testid=user-text]").first()).toContainText("看看我的工作区", {
          timeout: 20_000,
        });
        await expect(win.locator("[data-testid=bot-text]").first()).toContainText("向导里的第一句话", {
          timeout: 20_000,
        });
        // 第二步改的名字出现在左栏与顶栏，且是当前在聊的那只
        await expect(win.locator("[data-testid=current-bot]")).toContainText("小周");
        // 左栏只有一只：向导配的是"第一位同事"，不是又加一只
        await expect(win.locator("[data-testid=bot-item]")).toHaveCount(1);
      } finally {
        await app.close();
      }
    }

    {
      // 二次启动：已配模型 + 至少一只 Bot → 直接进主界面，不再弹向导
      const app = await launch(home);
      try {
        const win = await firstWindow(app);
        await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
        await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
        await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0);
        // 历史也还在：上一轮那句话不该因为重启消失
        await expect(win.locator("[data-testid=user-text]").first()).toContainText("看看我的工作区", {
          timeout: 20_000,
        });
      } finally {
        await app.close();
      }
    }
  } finally {
    await gateway.close();
    cleanup(home);
  }
});

test("中途关掉应用，下次从原步骤继续（密钥不落 localStorage）", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-onboard-resume-"));
  const gateway = await startGateway("继续之后的第一句话");

  try {
    {
      const app = await launch(home);
      try {
        const win = await firstWindow(app);
        await expect(win.locator("[data-testid=onboarding]")).toBeVisible({ timeout: 20_000 });
        // 走完第一步、在第二步填了一半就关掉
        await fillModelStep(win, gateway.baseURL);
        await win.locator("[data-testid=onboarding-bot-name]").fill("半途而废");
        // 等进度落盘：写 localStorage 是 effect，给它一拍
        await expect(win.locator("[data-testid=onboarding-step-2]")).toHaveAttribute("aria-current", "step");
        const stored = await win.evaluate(() => window.localStorage.getItem("hibot.onboarding") ?? "");
        expect(stored).toContain("半途而废");
        // 密钥与明文一个都不能进 localStorage
        expect(stored).not.toContain("sk-onboard-9999");
        expect(stored).not.toContain("apiKey");
      } finally {
        await app.close();
      }
    }

    {
      // 重新打开：从第二步继续，已经填过的名字还在
      const app = await launch(home);
      try {
        const win = await firstWindow(app);
        await expect(win.locator("[data-testid=onboarding]")).toBeVisible({ timeout: 20_000 });
        await expect(win.locator("[data-testid=onboarding-step-2]")).toHaveAttribute("aria-current", "step");
        await expect(win.locator("[data-testid=onboarding-bot-name]")).toHaveValue("半途而废");
      } finally {
        await app.close();
      }
    }
  } finally {
    await gateway.close();
    cleanup(home);
  }
});

test("跳过向导：明确说清「随时可以在设置里配」，不装作已经配好", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-onboard-skip-"));

  try {
    {
      const app = await launch(home);
      try {
        const win = await firstWindow(app);
        await expect(win.locator("[data-testid=onboarding]")).toBeVisible({ timeout: 20_000 });
        await win.locator("[data-testid=onboarding-skip]").click();
        await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0);

        // 跳过 ≠ 配好了：首屏必须如实说"先接上你自己的模型"，并给去配的入口
        await expect(win.locator("[data-testid=model-empty]")).toBeVisible({ timeout: 20_000 });
        await expect(win.locator("[data-testid=model-empty]")).toContainText("先接上你自己的模型");
        await expect(win.locator("[data-testid=model-empty-settings]")).toBeVisible();
      } finally {
        await app.close();
      }
    }

    {
      // 再启动一次：跳过是用户的决定，不能每次启动都再弹一遍
      const app = await launch(home);
      try {
        const win = await firstWindow(app);
        await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
        await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0);
        // 但"还没配模型"这件事仍然如实显示
        await expect(win.locator("[data-testid=model-empty]")).toBeVisible({ timeout: 20_000 });
      } finally {
        await app.close();
      }
    }
  } finally {
    cleanup(home);
  }
});

test("启动时 listAgents 失败：左栏给错误态与重试，点一下恢复（不是假空态）", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-onboard-agents-"));

  try {
    // HIBOT_FAIL_AGENTS=1 是**仅测试**的开关（见 packages/host/src/index.ts 的注释）：
    // 让第一次 GET /v1/agents 返回 500，把"拉列表失败"这条真实路径变成可复现的。
    // 用 HIBOT_MOCK_SCRIPT 让模型可用，否则启动向导会盖住左栏，看不到要验的东西。
    const app = await launch(home, { HIBOT_FAIL_AGENTS: "1", HIBOT_MOCK_SCRIPT: "echo" });
    try {
      const win = await firstWindow(app);
      await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

      // 关键：失败必须画成"没能读到"，而不是"没有 Bot"（债务表点名的那条假空态）
      const error = win.locator("[data-testid=bot-list-error]");
      await expect(error).toBeVisible({ timeout: 20_000 });
      await expect(error).toContainText("没能读到你的同事");
      await expect(win.locator("[data-testid=bot-list-empty]")).toHaveCount(0);
      // 消息区也不能跟着说"没有可聊的同事"
      await expect(win.locator("[data-testid=bot-empty]")).toHaveCount(0);

      // 点重试：这次宿主正常返回，左栏恢复
      await win.locator("[data-testid=bot-list-retry]").click();
      await expect(win.locator("[data-testid=bot-item]").first()).toBeVisible({ timeout: 20_000 });
      await expect(win.locator("[data-testid=bot-list-error]")).toHaveCount(0);
      await expect(win.locator("[data-testid=current-bot]")).toContainText("HiBot");
    } finally {
      await app.close();
    }
  } finally {
    cleanup(home);
  }
});

test("第一步：网关保存之后才拿得到模型清单（以前那颗按钮永远是灰的）", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-onboard-models-"));
  const gateway = await startGateway("清单里挑的模型");

  try {
    const app = await launch(home);
    try {
      const win = await firstWindow(app);
      await expect(win.locator("[data-testid=onboarding]")).toBeVisible({ timeout: 20_000 });

      /*
       * 清单接口（/settings/providers/:id/models）只按宿主里**已保存**的地址与密钥去问，
       * 所以还没保存时按钮必须是灰的；而灰按钮自己说不出原因，界面要当面写清"保存后就能取"。
       * 以前两件事都没有：按钮永远灰着，用户点不动也不知道为什么——刚在向导里测通的网关，
       * 反而拿不到模型列表。
       */
      const fetch = win.locator("[data-testid=onboarding-model-fetch]");
      await expect(fetch).toBeDisabled();
      await expect(win.locator("[data-testid=onboarding]")).toContainText("保存完这里就能取列表");

      await win.locator("[data-testid=onboarding-baseurl]").fill(gateway.baseURL);
      await win.locator("[data-testid=onboarding-model]").fill("test-model");
      await win.locator("[data-testid=onboarding-apikey]").fill("sk-onboard-7777");
      await win.locator("[data-testid=onboarding-test]").click();
      await expect(win.locator("[data-testid=onboarding-test-status]")).toContainText("连上了", {
        timeout: 15_000,
      });

      // 存下去之后立刻能取：不用关掉向导去设置里再找一遍网关
      await expect(fetch).toBeEnabled();
      await fetch.click();
      await expect(win.locator("[data-testid=onboarding-model-meta]")).toContainText("1 个模型", {
        timeout: 15_000,
      });
    } finally {
      await app.close();
    }
  } finally {
    await gateway.close();
    cleanup(home);
  }
});

test("第二步读不到同事：给错误态与重试，重试真的把名单拉回来、接着能走完", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-onboard-agents-retry-"));
  const gateway = await startGateway("重试之后说的第一句话");

  try {
    /*
     * 前两次 GET /v1/agents 都失败（HIBOT_FAIL_AGENTS=2，见 packages/host/src/index.ts）：
     * 第一次是启动时 App 拉名单，第二次是向导第二步自己读的那次——
     * 于是"没读到 + 重试"这条路径是真实发生的，不是摆出来的。
     */
    const app = await launch(home, { HIBOT_FAIL_AGENTS: "2" });
    try {
      const win = await firstWindow(app);
      await expect(win.locator("[data-testid=onboarding]")).toBeVisible({ timeout: 20_000 });
      await fillModelStep(win, gateway.baseURL);

      // 名单没读到：必须说"没读到"并给重试，而且不能放行「下一步」（没有可改的那只同事）
      const error = win.locator("[data-testid=onboarding-agents-load-error]");
      await expect(error).toBeVisible({ timeout: 20_000 });
      await expect(error).toContainText("没读到你的同事");
      await expect(win.locator("[data-testid=onboarding-create-bot]")).toBeDisabled();

      // 重试：第三次请求宿主正常返回，名单回来，按钮亮起
      await win.locator("[data-testid=onboarding-agents-load-retry]").click();
      await expect(win.locator("[data-testid=onboarding-agents-load-error]")).toHaveCount(0, {
        timeout: 20_000,
      });
      await expect(win.locator("[data-testid=onboarding-create-bot]")).toBeEnabled();

      /*
       * 接着走完：这一步同时证明"名单只有 App 一份真相"没被打破——
       * 向导自己读回来的那只同事经 onBotUpdated 交回 App，第三步的 onSent 才找得到它，
       * 顶栏与消息区才不会停在空白上（以前这种开局会一直卡在"没能读到你的同事"）。
       */
      await win.locator("[data-testid=onboarding-bot-name]").fill("重试回来的同事");
      await win.locator("[data-testid=onboarding-create-bot]").click();
      await expect(win.locator("[data-testid=onboarding-step-3]")).toHaveAttribute("aria-current", "step");
      await win.locator("[data-testid=onboarding-example]").click();
      await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0, { timeout: 20_000 });
      await expect(win.locator("[data-testid=bot-text]").first()).toContainText("重试之后说的第一句话", {
        timeout: 20_000,
      });
      await expect(win.locator("[data-testid=current-bot]")).toContainText("重试回来的同事");
    } finally {
      await app.close();
    }
  } finally {
    await gateway.close();
    cleanup(home);
  }
});

