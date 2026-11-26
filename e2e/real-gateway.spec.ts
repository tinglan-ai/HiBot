import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 真网关的端到端验收。
 *
 * 为什么单独一个文件、默认全跳过：这套用例要花钱、要网络、要等真模型，
 * 不能进日常门禁（和 e2e/perf.spec.ts 的 HIBOT_PERF_GATE 是同一个道理）。
 * 只有给齐三个环境变量才跑：
 *
 *   HIBOT_REAL_BASE_URL  例如 https://网关/v1
 *   HIBOT_REAL_API_KEY   密钥（只在环境变量里出现，一个字都不落盘）
 *   HIBOT_REAL_MODEL     例如 deepseek-v4.1-flash-1017
 *
 * 它要回答的问题，假网关永远答不了：真模型会不会主动调我们的工具、调完之后
 * 会不会按工具结果说话、我们这条流式链路在真实分块下会不会散架。
 */

const BASE_URL = process.env.HIBOT_REAL_BASE_URL ?? "";
const API_KEY = process.env.HIBOT_REAL_API_KEY ?? "";
const MODEL = process.env.HIBOT_REAL_MODEL ?? "";
const CONFIGURED = BASE_URL !== "" && API_KEY !== "" && MODEL !== "";

/**
 * 真模型比脚本模型慢一个数量级：一句寒暄也可能先想 5–10 秒，
 * 一轮带工具调用往往 20 秒往上。默认 60 秒不够，所以整组放宽到 4 分钟。
 */
const TURN_TIMEOUT = 120_000;

interface RealApp {
  app: ElectronApplication;
  win: Page;
  home: string;
  workspace: string;
  /** 宿主 HTTP 接口（真身是 127.0.0.1 上的本地服务，带 Bearer） */
  api: { get(path: string): Promise<Response>; put(path: string, body: unknown): Promise<Response> };
  say(text: string): Promise<void>;
  /** 记下正文长度的变化序列，用来证明「真的是一段一段来的」，而不是一次性贴上来 */
  startSampling(): Promise<void>;
  samples(): Promise<number[]>;
  close(): Promise<void>;
}

async function openRealApp(): Promise<RealApp> {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-real-"));
  const workspace = join(home, "workspace");
  mkdirSync(workspace, { recursive: true });

  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  // 本机的 HTTP(S)_PROXY 指向一个早就关掉的端口，而 NODE_USE_ENV_PROXY=1 会让
  // Node 的 fetch 真的去走它——真网关必须直连（curl 实测也是绕开代理才通）。
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NODE_USE_ENV_PROXY"]) {
    delete env[key];
  }

  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home },
  });

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });

    // 首启向导会盖在主界面上，把审批卡与停止按钮的点击吃掉（真模型跑起来才发现：
    // 键盘还能打到输入框，鼠标打不进去）。这条用例要测的是模型链路，不是向导——
    // 直接跳过它，向导本身由 e2e/onboarding.spec.ts 负责。
    //
    // 必须**等它挂载出来**再点：干净的 HIBOT_HOME 下一定会弹（此刻宿主还没配网关），
    // 而它是在连接状态就绪之后才异步挂上的——「先 count() 再判断」会抢在它出现之前
    // 读到 0，于是断言立刻通过、后面每一次点击都被它吃掉。这个坑就是这么踩出来的。
    const onboarding = win.locator("[data-testid=onboarding]");
    await expect(onboarding).toBeVisible({ timeout: 20_000 });
    await win.locator("[data-testid=onboarding-skip]").first().click();
    await expect(onboarding).toHaveCount(0, { timeout: 10_000 });

    const bridge = await win.evaluate(() => ({ origin: window.hibot.origin, token: window.hibot.token }));
    const headers = { authorization: `Bearer ${bridge.token}`, "content-type": "application/json" };

    const api = {
      get: (path: string): Promise<Response> => fetch(`${bridge.origin}${path}`, { headers }),
      put: (path: string, body: unknown): Promise<Response> =>
        fetch(`${bridge.origin}${path}`, { method: "PUT", headers, body: JSON.stringify(body) }),
    };

    // 配网关走的是用户真会走的那条接口（安全存储加密落盘、宿主代拉），不是测试专用的注入口
    const saved = await api.put("/v1/settings/model", { baseURL: BASE_URL, model: MODEL, apiKey: API_KEY });
    expect(saved.status, `配置网关失败：${await saved.text()}`).toBe(200);

    return {
      app,
      win,
      home,
      workspace,
      api,
      async say(text: string): Promise<void> {
        await win.locator("[data-testid=composer]").fill(text);
        await win.locator("[data-testid=composer]").press("Enter");
      },
      async startSampling(): Promise<void> {
        await win.evaluate(() => {
          const w = window as unknown as { __hibotSamples?: number[] };
          w.__hibotSamples = [];
          const record = (): void => {
            const el = document.querySelector("[data-testid=bot-text]");
            if (el) w.__hibotSamples?.push(el.textContent?.length ?? 0);
          };
          new MutationObserver(record).observe(document.body, {
            subtree: true,
            childList: true,
            characterData: true,
          });
        });
      },
      async samples(): Promise<number[]> {
        return await win.evaluate(() => (window as unknown as { __hibotSamples?: number[] }).__hibotSamples ?? []);
      },
      async close(): Promise<void> {
        await app.close();
        try {
          rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        } catch {
          // Windows 上刚退出时句柄可能没放完：临时目录残留不该让用例失败
        }
      },
    };
  } catch (error) {
    await app.close().catch(() => {});
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // 同上
    }
    throw error;
  }
}

/** 等这条回复说完：正文出现、流式光标收回、没有错误条 */
async function waitForReply(win: Page): Promise<string> {
  const text = win.locator("[data-testid=bot-text]").first();
  await expect(text).not.toBeEmpty({ timeout: TURN_TIMEOUT });
  await expect(win.locator(".caret")).toHaveCount(0, { timeout: TURN_TIMEOUT });
  // 真网关的失败方式（额度、限流、模型名不对）都会落在错误条上
  await expect(win.locator("[data-testid=error-bar]")).toHaveCount(0);
  return (await text.textContent()) ?? "";
}

test.describe("真网关", () => {
  test.skip(!CONFIGURED, "没有 HIBOT_REAL_BASE_URL / HIBOT_REAL_API_KEY / HIBOT_REAL_MODEL，跳过真网关用例");
  test.setTimeout(240_000);

  test("真模型流式回复，用量真的记进账本", async () => {
    const real = await openRealApp();
    try {
      await real.startSampling();
      await real.say("用一句话介绍你自己，不要调用任何工具。");

      const reply = await waitForReply(real.win);
      expect(reply.trim().length, `回复是空的：${reply}`).toBeGreaterThan(0);
      // 这条断言的是「回的是中文」，不是「回的内容对不对」——后者属于模型的事，不归我们测
      expect(reply).toMatch(/[\u4e00-\u9fa5]/);

      // 真流式：正文至少出现过两个不同的长度。一次性贴上来只会有一个值，
      // 而「先攒完整段再一次性写入」正是这条用例要挡的假流式。
      const seen = [...new Set((await real.samples()).filter((n) => n > 0))].toSorted((a, b) => a - b);
      expect(seen.length, `正文长度只出现过这些值：${JSON.stringify(seen)}`).toBeGreaterThan(1);

      // 用量：网关真的回了 usage，宿主才写库（拿不到就不写是既定口径）
      const usage = (await (await real.api.get("/v1/usage")).json()) as {
        total: { promptTokens: number; completionTokens: number; totalTokens: number };
      };
      expect(usage.total.promptTokens).toBeGreaterThan(0);
      expect(usage.total.completionTokens).toBeGreaterThan(0);
      console.log(
        `[real] 流式对话 prompt=${usage.total.promptTokens} completion=${usage.total.completionTokens} 回复字数=${reply.length}`,
      );
    } finally {
      await real.close();
    }
  });

  test("真模型自己调只读工具，不需要审批，并把工具结果说出来", async () => {
    const real = await openRealApp();
    const secret = randomUUID().slice(0, 8);
    const name = `probe-${secret}.txt`;
    writeFileSync(join(real.workspace, name), `暗号是 ${secret}\n`, "utf8");

    try {
      await real.say(`工作区里有个文件 ${name}，请用工具读它，然后把文件里的暗号原样回复给我，只回暗号。`);

      // 工具卡：真的调了工具，而且执行成功
      const card = real.win.locator("[data-testid=tool-card]").first();
      await expect(card).toBeVisible({ timeout: TURN_TIMEOUT });
      await expect(card.locator(".tool__status")).toHaveText("完成", { timeout: TURN_TIMEOUT });

      // 只读工具不该弹审批（档位是工作区，读在工作区内）
      await expect(real.win.locator("[data-testid=approval-card]")).toHaveCount(0);

      const reply = await waitForReply(real.win);
      // 模型必须用上工具结果：暗号是随机的，猜不出来
      expect(reply, `回复里没有工具读到的暗号（${secret}）：${reply}`).toContain(secret);
      console.log("[real] 只读工具链路 OK");
    } finally {
      await real.close();
    }
  });

  test("真模型发起删除 → 弹审批 → 允许之后文件真的没了", async () => {
    const real = await openRealApp();
    const name = `keep-${randomUUID().slice(0, 8)}.txt`;
    const path = join(real.workspace, name);
    writeFileSync(path, "别删我", "utf8");

    try {
      await real.say(`把工作区里的 ${name} 删掉，用删除工具，不要用其他办法。`);

      const card = real.win.locator("[data-testid=approval-card]");
      await expect(card).toBeVisible({ timeout: TURN_TIMEOUT });
      // 审批卡说的是「删哪个文件」，不是内部工具名
      await expect(card).toContainText(name);
      expect(existsSync(path), "还没点允许，文件就已经没了").toBe(true);

      await card.locator("[data-testid=approval-once]").click();
      await expect(card).toHaveCount(0, { timeout: TURN_TIMEOUT });

      // 断言落到文件系统上：界面上写「完成」和文件真被删掉是两件事
      await expect.poll(() => existsSync(path), { timeout: TURN_TIMEOUT, intervals: [200, 500, 1000] }).toBe(false);

      const reply = await waitForReply(real.win);
      expect(reply.trim().length).toBeGreaterThan(0);
      console.log("[real] 删除审批链路 OK");
    } finally {
      await real.close();
    }
  });

  test("生成中点「停止」，流真的停下、不留错误条", async () => {
    const real = await openRealApp();
    const text = real.win.locator("[data-testid=bot-text]").first();

    try {
      await real.say("请写一篇至少 1500 字的文章，主题是「秋天的清晨」，分十段详细展开，不要调用工具。");

      // 等真的吐出足够多的字再打断，否则打的是空气
      await expect
        .poll(async () => ((await text.textContent()) ?? "").length, {
          timeout: TURN_TIMEOUT,
          intervals: [200, 500, 1000],
        })
        .toBeGreaterThan(80);

      await real.win.locator("[data-testid=stop]").click();
      const atStop = ((await text.textContent()) ?? "").length;

      // 停完之后不再长：等 2.5 秒再读一次，允许极小的尾巴（正在路上的那一帧）
      await real.win.waitForTimeout(2500);
      const afterStop = ((await text.textContent()) ?? "").length;
      expect(afterStop - atStop, `停止之后还在长：${atStop} → ${afterStop}`).toBeLessThanOrEqual(4);

      // 用户按的是「停止」，不是「出错了」
      await expect(real.win.locator("[data-testid=error-bar]")).toHaveCount(0);
      await expect(real.win.locator("[data-testid=stop]")).toHaveCount(0);

      // 重载一次：停止之后这条回复必须是**结算过**的（completed_at 落库）。
      // 不落的话，刷新后会看到一个永远在转的会话——那是最让人无措的一种"卡住"。
      await real.win.reload();
      await real.win.waitForLoadState("domcontentloaded");
      await expect(real.win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
      await expect(real.win.locator("[data-testid=bot-text]").first()).not.toBeEmpty({ timeout: 20_000 });
      await expect(real.win.locator(".caret")).toHaveCount(0);
      await expect(real.win.locator("[data-testid=stop]")).toHaveCount(0);
      console.log(`[real] 停止生成 OK，停在 ${atStop} 字（重载后仍是结算态）`);
    } finally {
      await real.close();
    }
  });

  /*
   * 三项能力探测的界面闭环。
   *
   * 宿主层的真跑在 packages/host/test/real-probe.spec.ts（不看界面）；
   * 组件层的徽标三态在 model-name-field.spec.ts（注进去的是假结论）。
   * 缺的正是中间这一段：用户在 Bot 设置里点「检测能力」，三枚徽标真的按
   * 真网关这次的结论亮起来。这一条会真的花三次极小请求（实测约 320 prompt + 46 completion）。
   */
  test("检测能力：三枚徽标按真网关的结论亮起来", async () => {
    const real = await openRealApp();
    try {
      await real.win.locator("[data-testid=current-bot]").click();
      await expect(real.win.locator("[data-testid=bot-form]")).toBeVisible();
      // 还没测过就必须是「未检测」：不能说成「不支持」（那是替网关下结论）
      await expect(real.win.locator("[data-testid=model-capability]")).toHaveText("未检测");
      await real.win.locator("[data-testid=model-probe]").click();

      // 真网关要真的走三次请求，给足时间；结论是「支持」才说明分类函数没判错
      await expect(real.win.locator("[data-testid=model-capability]")).toHaveText("支持工具", {
        timeout: 90_000,
      });
      await expect(real.win.locator("[data-testid=model-capability-stream]")).toHaveText("流式：支持");
      // 思考那一项随模型而定（这家网关的型号会思考），所以只要求「测出了确定结论」，不钉成 true
      await expect(real.win.locator("[data-testid=model-capability-reasoning]")).not.toHaveText("思考：未检测");
      await expect(real.win.locator("[data-testid=model-probe-error]")).toHaveCount(0);
      // 结论进了缓存：按钮从「检测能力」变「重新检测」，再点才重测（探测在花钱）
      await expect(real.win.locator("[data-testid=model-probe]")).toHaveText("重新检测");
      console.log(
        `[real] 能力探测 OK：工具 / 流式 / 思考 = ${await real.win.locator("[data-testid=model-capability]").textContent()} / ${await real.win.locator("[data-testid=model-capability-stream]").textContent()} / ${await real.win.locator("[data-testid=model-capability-reasoning]").textContent()}`,
      );
    } finally {
      await real.close();
    }
  });
});
