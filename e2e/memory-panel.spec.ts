import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 「记忆」面板的编辑与回滚。
 *
 * e2e/memory.spec.ts 证明的是"它记得住"；这两条补的是用户能亲手做的两件事：
 * 改文件、滚回去。两者都必须落到**磁盘上的那份 Markdown**——面板只改了 state 的话，
 * 界面看着对、下次打开（甚至模型这一轮）看到的还是旧内容，这种假绿是最贵的一种。
 */

/** 记忆文件是纯文本：这几份内容里的关键词就是断言用的锚点 */
const OLD_MARKDOWN = ["# HiBot 的记忆", "", "- 初始的记忆：我习惯用浅色主题", ""].join("\n");
const NEW_MARKDOWN = ["# HiBot 的记忆", "", "- 改过的记忆：我其实习惯用深色主题", ""].join("\n");
const FIRST_MARKDOWN = ["# HiBot 的记忆", "", "- 第一版：早饭只喝黑咖啡", ""].join("\n");
const SECOND_MARKDOWN = ["# HiBot 的记忆", "", "- 第二版：早饭改喝豆浆", ""].join("\n");

function frame(delta: Record<string, unknown>, finish: string): string {
  return (
    `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] })}\n\n` +
    "data: [DONE]\n\n"
  );
}

/**
 * 假网关：`/models` 让顶栏的连通性探针变绿，`/chat/completions` 回一句普通文本。
 * 这两条用例验的是面板的读写与回滚，不需要模型发起工具调用。
 */
async function startGateway(): Promise<{ baseURL: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    if (path.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "test-model" }] }));
      return;
    }
    // 请求体读干净再回：不读完就写响应，HTTP 栈会先把连接掐掉
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(frame({ content: "好。" }, "stop"));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("假网关没起来");
  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

/** 宿主连接信息 + 这只 Bot。接口调用全部走它，不碰界面的 state */
interface Host {
  origin: string;
  token: string;
  agentId: string;
}

function headers(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

function memoryURL(host: Host): string {
  return `${host.origin}/v1/agents/${encodeURIComponent(host.agentId)}/memory`;
}

/** 直接问宿主要原文：界面显示得对不算数，文件换了才算 */
async function readMemoryFile(host: Host): Promise<{ path: string; markdown: string }> {
  const res = await fetch(memoryURL(host), { headers: headers(host.token) });
  expect(res.status).toBe(200);
  return (await res.json()) as { path: string; markdown: string };
}

/** 整份覆盖写入。宿主在写之前留快照，所以这一步顺带产生历史 */
async function writeMemoryFile(host: Host, markdown: string): Promise<void> {
  const res = await fetch(memoryURL(host), {
    method: "PUT",
    headers: headers(host.token),
    body: JSON.stringify({ markdown }),
  });
  expect(res.status).toBe(200);
}

/** 新家里的第一只 Bot——默认 Bot 由宿主种下，面板打开的就是它 */
async function firstAgentId(origin: string, token: string): Promise<string> {
  const res = await fetch(`${origin}/v1/agents`, { headers: headers(token) });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { agents: { id: string; name: string }[] };
  const first = body.agents[0];
  if (first === undefined) throw new Error("宿主里一个 Bot 都没有，记忆面板没得可开");
  return first.id;
}

async function launch(
  home: string,
  baseURL: string,
): Promise<{ win: Page; app: ElectronApplication; host: Host }> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...env } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...env, HIBOT_HEADLESS: "1", HIBOT_HOME: home },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  const { origin, token } = await win.evaluate(() => ({
    origin: window.hibot.origin,
    token: window.hibot.token,
  }));
  const saved = await fetch(`${origin}/v1/settings/model`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ baseURL, model: "test-model", apiKey: "sk-test-memory-panel" }),
  });
  expect(saved.status).toBe(200);
  await win.reload();
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 20_000 });
  // 向导没跳过就不该往下跑：后面点顶栏的按钮全是"被向导盖住"的假失败
  await expect(win.locator("[data-testid=onboarding]")).toHaveCount(0, { timeout: 20_000 });
  return { win, app, host: { origin, token, agentId: await firstAgentId(origin, token) } };
}

function cleanup(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
  }
}

test("编辑页签：改完保存，重新打开还在，磁盘上也真的换了", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-memory-edit-"));
  const gateway = await startGateway();
  try {
    const { win, app, host } = await launch(home, gateway.baseURL);
    try {
      // ① 初始记忆直接写盘：这条用例证明的是"编辑能改掉已有的东西"，初始内容怎么来不重要
      await writeMemoryFile(host, OLD_MARKDOWN);

      // ② 打开面板换编辑框：框里必须是磁盘上的原文，否则"改完保存"改的是猜的内容
      await win.locator("[data-testid=open-memory]").click();
      await expect(win.locator("[data-testid=memory-panel]")).toBeVisible({ timeout: 20_000 });
      // 面板读的是哪只 Bot 的文件：路径里得是我们刚写的那一只，否则后面的断言全是别人的数据
      await expect(win.locator("[data-testid=memory-path]")).toContainText(`${host.agentId}.md`);
      await win.locator("[data-testid=memory-tab-edit]").click();
      await expect(win.locator("[data-testid=memory-editor]")).toHaveValue(/浅色主题/);

      await win.locator("[data-testid=memory-editor]").fill(NEW_MARKDOWN);
      // 只改了没存：状态行得先说"还没存"，不能让用户以为已经落盘
      await expect(win.locator("[data-testid=memory-save-status]")).toContainText("改动还没保存");
      await win.locator("[data-testid=memory-save]").click();
      await expect(win.locator("[data-testid=memory-save-status]")).toContainText("已保存", {
        timeout: 20_000,
      });

      // ③ 关掉再打开：面板是重新挂载的，列表内容只能来自宿主，不是内存里残留的 state
      await win.locator("[data-testid=memory-close]").click();
      await expect(win.locator("[data-testid=memory-panel]")).toHaveCount(0);
      await win.locator("[data-testid=open-memory]").click();
      await expect(win.locator("[data-testid=memory-panel]")).toBeVisible({ timeout: 20_000 });
      await win.locator("[data-testid=memory-tab-entries]").click();
      // 整份覆盖写入：旧那条不见了，只剩新的一条
      await expect(win.locator("[data-testid=memory-entry]")).toHaveCount(1, { timeout: 20_000 });
      await expect(win.locator("[data-testid=memory-entry]")).toContainText("深色主题");

      // ④ 界面说的不算：再问宿主要一遍原文，文件真换了才算这条用例成立
      const onDisk = await readMemoryFile(host);
      expect(onDisk.markdown).toContain("深色主题");
      expect(onDisk.markdown).not.toContain("浅色主题");
      expect(onDisk.path).toContain(`${host.agentId}.md`);
    } finally {
      await app.close();
    }
  } finally {
    await gateway.close();
    cleanup(home);
  }
});

test("历史页签：回滚把内容换回上一版，磁盘也跟着回", async () => {
  test.setTimeout(180_000);
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-memory-restore-"));
  const gateway = await startGateway();
  try {
    const { win, app, host } = await launch(home, gateway.baseURL);
    try {
      // ① 第一版落盘（此时还没有快照：第一次写之前没有"旧内容"可留）
      await writeMemoryFile(host, FIRST_MARKDOWN);

      // ② 第二版从编辑页签保存。宿主覆盖之前会给第一版留快照，历史页签的来源就是它
      await win.locator("[data-testid=open-memory]").click();
      await expect(win.locator("[data-testid=memory-panel]")).toBeVisible({ timeout: 20_000 });
      await win.locator("[data-testid=memory-tab-edit]").click();
      await expect(win.locator("[data-testid=memory-editor]")).toHaveValue(/黑咖啡/);
      await win.locator("[data-testid=memory-editor]").fill(SECOND_MARKDOWN);
      await win.locator("[data-testid=memory-save]").click();
      await expect(win.locator("[data-testid=memory-save-status]")).toContainText("已保存", {
        timeout: 20_000,
      });
      // 先确认第二版真的落盘了：不确认它，"回滚成功"可能只是"文件压根没变过"
      const saved = await readMemoryFile(host);
      expect(saved.markdown).toContain("豆浆");
      expect(saved.markdown).not.toContain("黑咖啡");

      // ③ 历史页签里得真有一条快照——没有它，后面的回滚就是在滚空气
      await win.locator("[data-testid=memory-tab-history]").click();
      const versions = win.locator("[data-testid=memory-version]");
      await expect(versions.first()).toBeVisible({ timeout: 20_000 });
      await expect(win.locator("[data-testid=memory-history-empty]")).toHaveCount(0);

      // ④ 回滚会整份覆盖文件：必须先出确认层，而且得能取消
      await versions.first().locator("[data-testid=memory-restore]").click();
      await expect(win.locator("[data-testid=memory-restore-confirm]")).toBeVisible();
      await expect(win.locator("[data-testid=memory-restore-cancel]")).toBeVisible();
      await win.locator("[data-testid=memory-restore-confirm]").click();
      // 确认层收起 = 回滚请求已经回来（失败的话它会留在原地报原因）
      await expect(win.locator("[data-testid=memory-restore-confirm]")).toHaveCount(0, {
        timeout: 20_000,
      });

      // ⑤ 列表跟着回到上一版：只剩第一版那一句
      await win.locator("[data-testid=memory-tab-entries]").click();
      await expect(win.locator("[data-testid=memory-entry]")).toHaveCount(1, { timeout: 20_000 });
      await expect(win.locator("[data-testid=memory-entry]")).toContainText("黑咖啡");

      // ⑥ 宿主那份文件也确实回滚了。只改界面 state 的"回滚"下一次打开就露馅
      const onDisk = await readMemoryFile(host);
      expect(onDisk.markdown).toContain("黑咖啡");
      expect(onDisk.markdown).not.toContain("豆浆");
    } finally {
      await app.close();
    }
  } finally {
    await gateway.close();
    cleanup(home);
  }
});
