import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 四个浮层的四态（M2 收尾）：设置面板 / Bot 表单 / 群聊创建 / 启动向导。
 *
 * 界面级四态在 e2e/four-states.spec.ts 里已经逐条走过，但四个浮层当时没覆盖。
 * 它们现在的毛病是同一类：**读失败被画成"空"**——
 *   · 设置面板：/v1/providers 挂了，网关卡永远停在「正在读取网关…」（失败画成永远在读）；
 *   · Bot 表单：网关清单静默吞掉，模型清单按钮灰着只说"先选择网关"；
 *   · 群聊创建：拿不到名单就画「现在只有这一个 Bot」，用户以为同事全没了；
 *   · 启动向导：测失败与"还没填"都只表现为「下一步」灰着，动作该做什么分不清。
 *
 * 造失败的办法照抄 four-states.spec.ts：用 Playwright 的 route 让某条接口按宿主的样子回 500。
 * 这是渲染器真会收到的一种响应，不需要给宿主加测试开关。
 *
 * 每条都验同一件事的两面：失败时**不能**出现空态文案；撤掉失败点「重试」之后内容真的回来。
 *
 * 为什么一条用例串四个界面：起 Electron 一次要好几秒，四次启动换来的只是四个绿灯，
 * 而它们验的是同一套约定。分段用 test.step，红了看步骤名就知道是哪个浮层。
 * 也**故意不注入 HIBOT_MOCK_SCRIPT**：向导只在"没配模型"时自己弹出来，
 * 注入 mock 就再也看不到它，而那正是这条要覆盖的第四个界面（走用户自己配网关的真实路径）。
 */

/** 删临时数据目录：Windows 上退出后文件可能还被占着，收尾失败不该把已通过的用例判红 */
function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* 交给系统清理 */
  }
}

interface Session {
  win: Page;
  close(): Promise<void>;
}

async function openApp(): Promise<Session> {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-overlays-"));
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home },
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
        cleanup(home);
      },
    };
  } catch (error) {
    await app.close().catch(() => undefined);
    cleanup(home);
    throw error;
  }
}

/**
 * 让某条接口（按 pathname 认，不认查询串）回 500。
 *
 * 用 pathname 相等而不是 glob：带查询串的 glob 匹配要靠猜，而"哪一条接口"本来就该按路径说清楚。
 * 返回值就是 unroute 时要传的同一个匹配器。
 */
async function failEndpoint(win: Page, pathname: string): Promise<(url: URL) => boolean> {
  const match = (url: URL): boolean => url.pathname === pathname;
  await win.route(match, (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ code: "INTERNAL", detail: "四态抽查：这条接口被故意打回 500。" }),
    }),
  );
  return match;
}

test("四个浮层的四态：读失败说「没读到 + 重试」，不画成「空」", async () => {
  // 一条用例串四个界面，而且要和别的 spec 并行抢 CPU：默认 60s 太紧，红了只是白等一次
  test.setTimeout(120_000);
  const session = await openApp();
  try {
    const { win } = session;

    await test.step("启动向导：测不通与「还没配」是两句不同的话", async () => {
      await expect(win.locator("[data-testid=onboarding]")).toBeVisible({ timeout: 20_000 });
      const hint = win.locator("[data-testid=onboarding-test-hint]");

      // 还没填：说的是"还没配"，动作是去填——不是"没测通"
      await expect(hint).toContainText("还没配");
      await expect(win.locator("[data-testid=onboarding-test]")).toBeDisabled();

      // 填一个必然连不上的网关：127.0.0.1:1 立刻被拒，不用等超时
      await win.locator("[data-testid=onboarding-baseurl]").fill("http://127.0.0.1:1/v1");
      await win.locator("[data-testid=onboarding-model]").fill("m-hand-typed");
      await win.locator("[data-testid=onboarding-apikey]").fill("sk-overlay-0000");
      await expect(win.locator("[data-testid=onboarding-test]")).toBeEnabled();
      await win.locator("[data-testid=onboarding-test]").click();

      const status = win.locator("[data-testid=onboarding-test-status]");
      await expect(status).toHaveAttribute("role", "alert", { timeout: 20_000 });
      // 这条是"测失败 ≠ 没配"的关键：话换了，而且不再说"还没配"
      await expect(hint).toContainText("没测通");
      await expect(hint).not.toContainText("还没配");
      // 没测通就放行，等于把用户推进一个必然聊不了的界面
      await expect(win.locator("[data-testid=onboarding-next]")).toBeDisabled();

      // 跳过：向导收起，主界面照常可用（后面三个浮层从这里开始）
      await win.locator("[data-testid=onboarding-skip]").click();
      await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0);
    });

    await test.step("设置面板：网关卡读失败说「没能读到网关」，不是「还没有网关」", async () => {
      const match = await failEndpoint(win, "/v1/settings/providers");
      await win.locator("[data-testid=open-settings]").click();
      const panel = win.locator("[data-testid=settings-panel]");
      await expect(panel).toBeVisible({ timeout: 10_000 });

      const error = win.locator("[data-testid=settings-providers-error]");
      await expect(error).toBeVisible({ timeout: 10_000 });
      await expect(error).toContainText("没能读到网关");
      // 假态的反面：读失败时不许说「还没有网关」——网关在库里，只是这次没读到
      await expect(panel).not.toContainText("还没有网关");
      await expect(win.locator("[data-testid=settings-provider]")).toHaveCount(0);

      // 撤掉失败再点重试：向导第一步已经存进去一个网关，它必须回来
      await win.unroute(match);
      await win.locator("[data-testid=settings-providers-retry]").click();
      await expect(win.locator("[data-testid=settings-provider]")).toHaveCount(1, { timeout: 10_000 });
      await expect(win.locator("[data-testid=settings-providers-error]")).toHaveCount(0);

      await win.getByRole("button", { name: "关闭" }).click();
      await expect(panel).toHaveCount(0);
    });

    await test.step("Bot 表单：没读到网关给重试，模型名仍能手填并真的存下来", async () => {
      const match = await failEndpoint(win, "/v1/settings/providers");
      await win.locator("[data-testid=bot-new]").click();
      const form = win.locator("[data-testid=bot-form]");
      await expect(form).toBeVisible({ timeout: 10_000 });

      const error = win.locator("[data-testid=bot-providers-error]");
      await expect(error).toBeVisible({ timeout: 10_000 });
      await expect(error).toContainText("没能读到网关");

      // 模型清单拉不到，但输入框必须还能用：这是用户此刻唯一的出路
      const model = win.locator("[data-testid=bot-model]");
      await expect(model).toBeEnabled();
      await model.fill("m-hand-typed");
      await expect(model).toHaveValue("m-hand-typed");
      // 灰按钮要说清为什么灰：不是"先选择网关"，是"没读到网关"
      const fetch = win.locator("[data-testid=bot-model-fetch]");
      await expect(fetch).toBeDisabled();
      await expect(fetch).toHaveAttribute("title", /没读到网关/);

      await win.unroute(match);
      await win.locator("[data-testid=bot-providers-retry]").click();
      await expect(win.locator("[data-testid=bot-provider]")).toBeVisible({ timeout: 10_000 });
      await expect(win.locator("[data-testid=bot-providers-error]")).toHaveCount(0);

      /*
       * 同一格里的第二件事：模型清单读失败。
       *
       * 第一次请求打回 500（宿主忙/网关崩），第二次按宿主真会回的样子给一份清单——
       * 这样"点了重试内容真的回来"才有得验，而不是只证明按钮能点。
       * 清单的形状取自 @hibot/protocol 的 ProviderModels（models / fetchedAt / fromCache）。
       */
      let modelCalls = 0;
      await win.route(
        (url) => url.pathname.endsWith("/models"),
        async (route) => {
          modelCalls += 1;
          if (modelCalls === 1) {
            await route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({ code: "INTERNAL", detail: "四态抽查：模型清单被故意打回 500。" }),
            });
            return;
          }
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              models: ["m-hand-typed", "m-other"],
              fetchedAt: Date.now(),
              fromCache: false,
            }),
          });
        },
      );
      await win.locator("[data-testid=bot-model-fetch]").click();
      const modelError = win.locator("[data-testid=bot-model-load-error]");
      await expect(modelError).toBeVisible({ timeout: 10_000 });
      // 「没读到清单」不是「这个网关没有模型」：前者点重试能好，后者不能替网关下结论
      await expect(modelError).toContainText("没读到模型清单");
      await expect(win.locator("[data-testid=bot-model-meta]")).toHaveCount(0);
      // 清单没拉到的时候，手填依然是出路
      await expect(model).toBeEnabled();

      await win.locator("[data-testid=bot-model-load-retry]").click();
      await expect(win.locator("[data-testid=bot-model-meta]")).toContainText("2 个模型", {
        timeout: 10_000,
      });
      await expect(win.locator("[data-testid=bot-model-load-error]")).toHaveCount(0);

      await win.locator("[data-testid=bot-name]").fill("小周");
      await win.locator("[data-testid=bot-save]").click();
      await expect(form).toHaveCount(0, { timeout: 10_000 });
      await expect(win.locator("[data-testid=current-bot]")).toContainText("小周", { timeout: 10_000 });

      // 手填的模型名真的落库了：再打开这只 Bot 的设置，值还在（不是"填了但没要"）
      await win.locator("[data-testid=bot-edit]").click();
      await expect(win.locator("[data-testid=bot-form]")).toBeVisible({ timeout: 10_000 });
      await expect(win.locator("[data-testid=bot-model]")).toHaveValue("m-hand-typed", { timeout: 10_000 });
      await win.locator("[data-testid=bot-cancel]").click();
      await expect(win.locator("[data-testid=bot-form]")).toHaveCount(0);
    });

    await test.step("群聊创建：没读到同事时不许说「现在只有这一个 Bot」；重试后名单回来", async () => {
      const match = await failEndpoint(win, "/v1/agents");
      await win.locator("[data-testid=open-sessions]").click();
      await expect(win.locator("[data-testid=sessions-panel]")).toBeVisible({ timeout: 10_000 });
      // 主界面手上已经有两只 Bot，所以这颗按钮是亮的；要验的正是"浮层里没读到"
      const newGroup = win.locator("[data-testid=session-new-group]");
      await expect(newGroup).toBeEnabled();
      await newGroup.click();

      const panel = win.locator("[data-testid=group-panel]");
      await expect(panel).toBeVisible({ timeout: 10_000 });
      const error = win.locator("[data-testid=group-members-error]");
      await expect(error).toBeVisible({ timeout: 10_000 });
      await expect(error).toContainText("没能读到同事");
      // 读失败不许画成"这里只有你自己"——那是另一件事，用户会以为同事都没了
      await expect(panel).not.toContainText("现在只有这一个 Bot");
      await expect(win.locator("[data-testid=group-member]")).toHaveCount(0);

      await win.unroute(match);
      await win.locator("[data-testid=group-members-retry]").click();
      await expect(win.locator("[data-testid=group-member]")).toHaveCount(1, { timeout: 10_000 });
      await expect(win.locator("[data-testid=group-members-error]")).toHaveCount(0);

      // Esc 关闭（use-dialog-focus 接管），回到主界面
      await win.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
    });

    await test.step("群聊创建：只剩一位可选同事时说清「至少要两位」，创建按钮点不了", async () => {
      /*
       * 造出"读到了、但只有当前这一位"：把接口回的真名单过滤成只剩当前 Bot。
       * 不手搓 AgentSummary 的字段——那等于把协议形状抄进测试，接口一改测试先红。
       * 这条路真的会走到：主界面手里是两只，另一端刚好把另一只归档了。
       */
      await win.route(
        (url) => url.pathname === "/v1/agents",
        async (route) => {
          const res = await route.fetch();
          const body = (await res.json()) as { agents: Array<{ name: string }> };
          await route.fulfill({
            response: res,
            body: JSON.stringify({ agents: body.agents.filter((agent) => agent.name === "小周") }),
          });
        },
      );
      await win.locator("[data-testid=open-sessions]").click();
      await win.locator("[data-testid=session-new-group]").click();
      await expect(win.locator("[data-testid=group-panel]")).toBeVisible({ timeout: 10_000 });

      // 读到了、也确实只有一位：这时候才轮到空态说"下一步做什么"
      await expect(win.locator("[data-testid=group-need-two]")).toContainText("至少要两位同事", {
        timeout: 10_000,
      });
      await expect(win.locator("[data-testid=group-create]")).toBeDisabled();
      await expect(win.locator("[data-testid=group-members-error]")).toHaveCount(0);
    });
  } finally {
    await session.close();
  }
});
