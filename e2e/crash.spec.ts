import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { electronArgs } from "./launch.js";

/**
 * 故障注入：真的把东西弄坏，然后看产品有没有丢东西、有没有重复、状态对不对。
 *
 * 与其它 spec 的两条区别是刻意的：
 * 1. **杀进程用真杀**（SIGKILL，Windows 上是 TerminateProcess）。app.close() 走
 *    before-quit → host.close() → db.close()，那是优雅退出：WAL 被收干净、等待者被叫醒，
 *    测出来的"没事"是收尾逻辑的功劳，不是崩溃安全的功劳。
 * 2. **断言读库**。界面没有两条不等于库里只有一条——前者可以是渲染层去重的结果。
 *    node:sqlite 直接开同一个库文件问行数、问 completed_at。
 */

// 每个用例都要起两次 Electron（被杀一次、重启一次），60s 不够用
test.setTimeout(150_000);

/** 杀完到重启之间给 Chromium 一点时间放掉 user-data-dir，否则重启会撞 "Unable to move the cache" */
const RESTART_GRACE_MS = 400;

interface Session {
  app: ElectronApplication;
  win: Page;
}

/** 起一台真 Electron。mock 网关脚本与节流毫秒数都从这里进 */
async function launch(home: string, env: Record<string, string> = {}): Promise<Session> {
  const { ELECTRON_RUN_AS_NODE: _ignored, ...base } = process.env;
  const app = await electron.launch({
    args: electronArgs(home),
    env: { ...base, HIBOT_HEADLESS: "1", HIBOT_HOME: home, ...env },
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 30_000 });
  return { app, win };
}

/**
 * 真杀。
 *
 * 不用 process.exit：它仍然会同步跑一遍 exit 监听（外壳在那里记退出日志）。
 * TerminateProcess 连这个都不给，子进程还会变成孤儿继续跑——场景 5 的"重复副作用"
 * 正建立在这个事实上：父进程死了，那条命令已经把 x 写进文件了。
 */
async function hardKill(session: Session): Promise<void> {
  const pid = session.app.process().pid;
  if (pid === undefined) throw new Error("拿不到 Electron 主进程 pid，杀不了");
  process.kill(pid, "SIGKILL");
  // Playwright 会自己察觉进程没了；这里只等它放掉句柄
  await session.app.close().catch(() => {});
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      break;
    }
    if (Date.now() > deadline) throw new Error(`进程 ${pid} 十秒内没退掉`);
    await new Promise((done) => setTimeout(done, 50));
  }
  await new Promise((done) => setTimeout(done, RESTART_GRACE_MS));
}

/** 直接问库。只在应用已经死掉时调：两个写者会让 SQLITE_BUSY 混进断言 */
function sql<T>(home: string, query: string, ...params: Array<string | number | null>): T[] {
  const db = new DatabaseSync(join(home, "hibot.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare(query).all(...params) as unknown as T[];
  } finally {
    db.close();
  }
}

/** 在渲染器里直接打宿主 HTTP：界面入口缺失时，用它验证"产品能力"这一层有没有断 */
async function api(
  win: Page,
  path: string,
  init?: { method?: string; body?: unknown },
): Promise<{ status: number; body: string }> {
  return win.evaluate(
    async (input: { path: string; method: string; body: string | null }) => {
      const bridge = (window as unknown as { hibot: { origin: string; token: string } }).hibot;
      const res = await fetch(`${bridge.origin}${input.path}`, {
        method: input.method,
        headers: { authorization: `Bearer ${bridge.token}`, "content-type": "application/json" },
        ...(input.body === null ? {} : { body: input.body }),
      });
      return { status: res.status, body: await res.text() };
    },
    { path, method: init?.method ?? "GET", body: init?.body === undefined ? null : JSON.stringify(init.body) },
  );
}

function cleanup(home: string): void {
  try {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 上 Electron 刚退出时句柄可能还没放完：临时目录残留不该让用例失败
    }
  } catch {
    /* 收尾失败不该把已经通过的用例判红（Windows 上索引/杀毒可能还占着文件） */
  }
}

/**
 * 说一句话。
 *
 * **先等输入框可用**：会话载入中它是 disabled 的，那时 fill 能填进去、回车却什么都不做——
 * 整跑（机器更忙、载入更慢）里就会变成"发了但没发出去"，而失败信息看起来像产品没报错。
 * 这类"测试替产品背锅"的红必须从工具函数这一层消掉。
 */
async function say(win: Page, text: string): Promise<void> {
  const composer = win.locator("[data-testid=composer]");
  await expect(composer).toBeEnabled({ timeout: 30_000 });
  await composer.fill(text);
  await composer.press("Enter");
}

/**
 * 让目录真的写不进去。
 *
 * Windows 上没法给某个目录单独造一块满盘（要做小体积卷得管理员权限），所以用
 * 权限拒绝来替代：对进程而言，`EACCES` 和 `ENOSPC` 都是"这次写入失败了"，
 * 产品要给出的反应完全相同（可读的错误、不丢已写的内容、库不坏）。
 */
function denyWrite(dir: string): void {
  if (process.platform === "win32") {
    execFileSync("icacls", [dir, "/deny", `${userInfo().username}:(W)`], { stdio: "ignore" });
    return;
  }
  execFileSync("chmod", ["0555", dir], { stdio: "ignore" });
}

/** 把权限还回去：否则临时目录删不掉，后面的用例也会被连累 */
function allowWrite(dir: string): void {
  if (process.platform === "win32") {
    execFileSync("icacls", [dir, "/remove:d", userInfo().username], { stdio: "ignore" });
    return;
  }
  execFileSync("chmod", ["0755", dir], { stdio: "ignore" });
}
/**
 * 场景 1：流式中强杀。
 *
 * 现场：用户发了一句话，模型正在一个字一个字地吐，进程在这时被结束。
 * 重启后必须成立三件事——用户那句话只有一条、助手那条留着半截但**没有**被标成完成
 * （标成完成就再也点不动「重新生成」）、界面不会一直假装还在输入。
 *
 * 节流 1.5s 是给"确实还在流"留出的窗口：echo mock 按 reasoning → text → usage → done
 * 逐个事件吐，正文出现在第 3 秒、done 在第 6 秒，中间有三秒可以下刀。
 */
test("流式中强杀：用户消息不重复，助手那条停在未完成", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-crash-stream-"));
  try {
    {
      const session = await launch(home, { HIBOT_MOCK_SCRIPT: "echo", HIBOT_MOCK_DELAY_MS: "1500" });
      await say(session.win, "数到一百");
      // 正文出现 = 已经落过片段、回合还没结束（done 还要 1.5s 才来）
      await expect(session.win.locator("[data-testid=bot-text]").first()).toBeVisible({ timeout: 30_000 });
      await hardKill(session);
    }

    // 库里：各一条，助手未完成
    const byRole = sql<{ role: string; n: number }>(home, "SELECT role, COUNT(*) AS n FROM messages GROUP BY role");
    expect(byRole).toEqual(
      expect.arrayContaining([
        { role: "user", n: 1 },
        { role: "assistant", n: 1 },
      ]),
    );
    // 同一句话不许出现两条（client_message_id 幂等 + 重启不重发）
    const sameText = sql<{ n: number }>(
      home,
      "SELECT COUNT(*) AS n FROM messages m JOIN message_parts p ON p.message_id = m.id WHERE m.role = 'user' AND p.content = ?",
      "数到一百",
    );
    expect(sameText[0]?.n).toBe(1);

    const assistants = sql<{ id: string; completed_at: number | null; parts: number; text: string | null }>(
      home,
      `SELECT m.id AS id, m.completed_at AS completed_at,
              (SELECT COUNT(*) FROM message_parts p WHERE p.message_id = m.id) AS parts,
              (SELECT p.content FROM message_parts p WHERE p.message_id = m.id AND p.kind = 'text' LIMIT 1) AS text
         FROM messages m WHERE m.role = 'assistant'`,
    );
    const assistant = assistants[0];
    expect(assistant?.completed_at).toBeNull();
    // 已经吐出来的字不能丢：重启后用户还看得见它们
    expect(assistant?.text).toContain("数到一百");
    expect(assistant?.parts ?? 0).toBeGreaterThan(0);

    {
      const session = await launch(home, { HIBOT_MOCK_SCRIPT: "echo" });
      const { win } = session;
      await expect(win.locator("[data-testid=user-text]")).toHaveCount(1, { timeout: 30_000 });
      await expect(win.locator("[data-testid=bot-text]").first()).toContainText("数到一百");
      // 不许一直假装在输入：重启后没有任何回合在跑，光标必须灭掉
      await expect(win.locator(".caret")).toHaveCount(0);

      /**
       * 「重新生成」这一层要分开说清楚：
       * 宿主侧重试接口的判据就是"这条用户消息后面有没有**已完成**的助手回复"
       * （见 app.ts 的 retry 路由），这里直接打一下接口，证明能力没断（200 而不是 409）。
       * 但界面上目前**没有**这个入口——错误条只在本次运行里出过错时才出现，重启后
       * 没有任何东西把它挂回来。这是渲染器的缺口，不在本次改的文件范围内。
       */
      const userMessage = sql<{ id: string; session_id: string }>(
        home,
        "SELECT id, session_id FROM messages WHERE role = 'user'",
      )[0];
      expect(userMessage).toBeDefined();
      const retried = await api(
        win,
        `/v1/sessions/${encodeURIComponent(userMessage?.session_id ?? "")}/messages/${encodeURIComponent(userMessage?.id ?? "")}/retry`,
        { method: "POST" },
      );
      expect(retried.status, `重新生成被拒：${retried.body}`).toBe(200);

      // 重跑之后依然只有一条用户消息：重新生成不会把用户那句话再插一遍
      await expect(win.locator("[data-testid=user-text]")).toHaveCount(1, { timeout: 30_000 });
      expect(sql<{ n: number }>(home, "SELECT COUNT(*) AS n FROM messages WHERE role = 'user'")[0]?.n).toBe(1);
      await session.app.close();
    }
  } finally {
    cleanup(home);
  }
});

/**
 * 场景 2：写文件写到一半。
 *
 * write_file 号称原子写：先写 `.名字.hibot-tmp`，再 rename 覆盖目标。这条验它的两条边
 * ——写临时文件时失败、rename 时失败——再加一刀真杀证明崩溃不会把目标文件写坏。
 *
 * 诚实说明：原子写的窗口只有亚毫秒，用 E2E 靠"在写的过程中按下去"几乎不可能正好命中。
 * 所以这里不赌运气，而是把窗口的两侧分别注入一次失败（临时路径被目录占住、目标路径
 * 被目录占住），用确定的失败来验证同一条不变式。
 */
const writeScript = (path: string, content: string): string =>
  `tool_call:write_file:${JSON.stringify({ path, content })}`;

test("写文件写到一半：原文件一字未动，不会出现半个文件", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-crash-write-"));
  const workspace = join(home, "workspace");
  const note = join(workspace, "note.md");
  const original = "原始内容：这一行在崩溃之后必须还在";
  try {
    mkdirSync(workspace, { recursive: true });
    writeFileSync(note, original, "utf8");
    // 临时路径被一个目录占住：atomicWrite 的第一步（写 tmp）就会失败
    mkdirSync(join(workspace, ".note.md.hibot-tmp"));

    {
      const session = await launch(home, { HIBOT_MOCK_SCRIPT: writeScript("note.md", "新内容，不该出现") });
      await say(session.win, "把 note 改成新内容");
      // 同上：只认最新那张卡（这个 home 是干净的，但保持与其它段一致，免得以后加段落又撞）
      await expect(session.win.locator("[data-testid=tool-card]").last().locator(".tool__status")).toHaveText("失败", {
        timeout: 30_000,
      });
      // 原文件必须**逐字节**还是原来那句：截断成 0 字节也算数据丢失
      expect(readFileSync(note, "utf8")).toBe(original);
      await session.app.close();
    }

    // 第二种失败点：临时文件写成功了，rename 到目标时目标是个目录
    rmSync(join(workspace, ".note.md.hibot-tmp"), { recursive: true, force: true });
    const occupied = join(workspace, "occupied.md");
    mkdirSync(occupied);
    writeFileSync(join(occupied, "里面.txt"), "这个文件不该被碰", "utf8");

    {
      const session = await launch(home, { HIBOT_MOCK_SCRIPT: writeScript("occupied.md", "x".repeat(2048)) });
      await say(session.win, "写 occupied.md");
      /*
       * 用 .last()：同一个 home 里前面那段已经留下过一张失败卡，历史一读回来就是两张。
       * 这里关心的是**这一句**的结果；不加 .last() 会撞 strict mode（两张都匹配），
       * 失败信息看起来像"状态不对"，其实是选择器没限定到最新那张。
       */
      await expect(session.win.locator("[data-testid=tool-card]").last().locator(".tool__status")).toHaveText("失败", {
        timeout: 30_000,
      });
      // 目标还是那个目录，里面的东西没动
      expect(statSync(occupied).isDirectory()).toBe(true);
      expect(readFileSync(join(occupied, "里面.txt"), "utf8")).toBe("这个文件不该被碰");
      await session.app.close();
    }

    // 第三种：真的在回合中间杀一次。目标文件只能是"完整的旧内容"或"完整的新内容"
    const big = "B".repeat(8192);
    writeFileSync(note, original, "utf8");
    {
      const session = await launch(home, {
        HIBOT_MOCK_SCRIPT: writeScript("note.md", big),
        HIBOT_MOCK_DELAY_MS: "700",
      });
      await say(session.win, "把 note 换成那八 KB");
      // 同一个会话里前面两个用例留下了两张失败卡，这里只关心最新那张
      await expect(session.win.locator("[data-testid=tool-card]").last()).toBeVisible({ timeout: 30_000 });
      await hardKill(session);
    }
    const after = readFileSync(note, "utf8");
    expect([original, big], "目标文件既不是完整的旧内容也不是完整的新内容（半截）").toContain(after);
    // 崩溃点留下的临时文件不许被当成目标文件：它要么不存在，要么内容完整
    const tmp = join(workspace, ".note.md.hibot-tmp");
    if (existsSync(tmp)) expect([original, big]).toContain(readFileSync(tmp, "utf8"));
  } finally {
    cleanup(home);
  }
});
/**
 * 场景 3：两个会话各挂一条待审批，重启后两条都在、都能分别续跑、不串台。
 *
 * resume.spec 覆盖的是"单会话挂起能续跑"。跨会话是另一件事：两条断点属于两个不同的
 * 会话，恢复时按会话排队（app.ts 的 recoverSession），谁先谁后、会不会把 A 的审批
 * 执行到 B 的会话里，只有真跑一遍才知道。
 *
 * 用 write_file 写 `secrets/.env` 当审批触发器：它是"像密钥文件"的路径，规则是
 * **每次都问、不许记住**（grantScope null），所以两条审批都必然停在界面上等点击；
 * 而写入本身是幂等的，两条都执行成功也不会互相干扰。
 */
const SECRET_SCRIPT = `tool_call:write_file:${JSON.stringify({ path: "secrets/.env", content: "TOKEN=1" })}`;

test("两个会话各挂一条审批：重启后都在，分别续跑且不串台", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-crash-approvals-"));
  const envFile = join(home, "workspace", "secrets", ".env");
  try {
    // write_file 不自动建目录，而且这是有意的（写错路径比建一堆空目录更该报错）
    mkdirSync(join(home, "workspace", "secrets"), { recursive: true });

    /**
     * 两条待审批分两次启动来造，不是因为产品，而是因为 mock 网关的脾气：
     * 脚本化 Provider 的"第 1 轮发起工具调用、之后回文本"是按**进程**计数的，
     * 一个进程里只造得出一条审批。两个进程各挂一条，恰好也是真实用户的样子
     * （今天挂一条、明天挂一条）。
     */
    {
      const session = await launch(home, { HIBOT_MOCK_SCRIPT: SECRET_SCRIPT });
      const { win } = session;
      await say(win, "会话甲：把 Token 写进去");
      await expect(win.locator("[data-testid=approval-card]")).toBeVisible({ timeout: 30_000 });
      await hardKill(session);
    }
    {
      const session = await launch(home, { HIBOT_MOCK_SCRIPT: SECRET_SCRIPT });
      const { win } = session;
      // 新建第二个对话，让它也挂一条（第一个会话那条此时已是"挂起"）
      await win.locator("[data-testid=open-sessions]").click();
      await expect(win.locator("[data-testid=sessions-panel]")).toBeVisible();
      await win.locator("[data-testid=session-new]").click();
      await expect(win.locator("[data-testid=sessions-panel]")).toHaveCount(0);
      await expect(win.locator("[data-testid=composer]")).toBeEnabled({ timeout: 20_000 });
      await say(win, "会话乙：也写一次");
      await expect(win.locator("[data-testid=approval-card]")).toBeVisible({ timeout: 30_000 });
      await hardKill(session);
    }

    // 两条断点、两条会话、没有人批准过
    const journals = sql<{ approval_id: string; session_id: string }>(home, "SELECT approval_id, session_id FROM turn_journal");
    expect(journals).toHaveLength(2);
    expect(new Set(journals.map((row) => row.session_id)).size).toBe(2);
    expect(existsSync(envFile)).toBe(false);

    {
      const session = await launch(home, { HIBOT_MOCK_SCRIPT: "echo" });
      const { win } = session;
      await win.locator("[data-testid=open-approvals]").click();
      const items = win.locator("[data-testid=pending-item]");
      await expect(items).toHaveCount(2, { timeout: 30_000 });
      // 两条都必须是"已挂起"：重启后没人再等它们，界面要说清楚
      await expect(win.locator("[data-testid=pending-suspended]")).toHaveCount(2);

      // 只批准第一条：另一条必须原样停在那里
      await items.first().locator("[data-testid=pending-once]").click();
      await expect
        .poll(() => sql<{ n: number }>(home, "SELECT COUNT(*) AS n FROM tool_audit").at(0)?.n ?? 0, { timeout: 30_000 })
        .toBe(1);

      const auditSessions = sql<{ session_id: string }>(home, "SELECT session_id FROM tool_audit");
      const restJournals = sql<{ session_id: string }>(home, "SELECT session_id FROM turn_journal");
      expect(restJournals).toHaveLength(1);
      // 不串台：执行发生在被批准那条自己的会话里，剩下的断点还在**另一个**会话
      expect(auditSessions[0]?.session_id).not.toBe(restJournals[0]?.session_id);
      const doneAfterFirst = sql<{ session_id: string; done: number }>(
        home,
        "SELECT session_id, SUM(CASE WHEN completed_at IS NOT NULL THEN 1 ELSE 0 END) AS done FROM messages WHERE role = 'assistant' GROUP BY session_id",
      );
      expect(doneAfterFirst.filter((row) => row.done === 1)).toHaveLength(1);

      // 剩下的那条照样能续跑
      await items.first().locator("[data-testid=pending-once]").click();
      await expect
        .poll(() => sql<{ n: number }>(home, "SELECT COUNT(*) AS n FROM turn_journal").at(0)?.n ?? 0, {
          timeout: 30_000,
        })
        .toBe(0);
      const finalAudit = sql<{ session_id: string; outcome: string }>(home, "SELECT session_id, outcome FROM tool_audit");
      expect(finalAudit).toHaveLength(2);
      expect(finalAudit.every((row) => row.outcome === "ok")).toBe(true);
      expect(new Set(finalAudit.map((row) => row.session_id)).size).toBe(2);
      const allDone = sql<{ n: number }>(
        home,
        "SELECT COUNT(*) AS n FROM messages WHERE role = 'assistant' AND completed_at IS NOT NULL",
      );
      expect(allDone[0]?.n).toBe(2);
      // 每条会话只有一条用户消息：恢复不需要用户再说一遍
      expect(sql<{ n: number }>(home, "SELECT COUNT(*) AS n FROM messages WHERE role = 'user'")[0]?.n).toBe(2);

      await session.app.close();
    }

    // 两条都真的执行了：文件在，内容对
    expect(readFileSync(envFile, "utf8")).toBe("TOKEN=1");
  } finally {
    cleanup(home);
  }
});

/**
 * 场景 4 之一：写盘被系统拒绝（磁盘满在 Windows 上的替代）。
 *
 * Windows 上没法给某个目录单独造一块满盘（做小体积卷要管理员权限），所以用权限拒绝
 * 来替代：对进程而言 EACCES 与 ENOSPC 是同一件事——这次写不进去。产品要给出的反应
 * 完全相同：一个看得懂的失败态、已写的内容不丢、库不坏。
 *
 * 先跑一次**不拒绝**的对照组：同样的脚本、同样的路径写得进去。没有这一步，"失败"
 * 就说不清是权限造成的还是工具本来就不工作。
 *
 * 造不出来的那条要说白：**"磁盘真的被写满"这个场景本用例没有测**，测的是
 * "写入被系统拒绝"。
 */
test("写不进去（磁盘满的替代）：给出失败态，原来的内容不丢、库不坏", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-crash-enospc-"));
  const out = join(home, "workspace", "out");
  const target = join(out, "report.md");
  const first = "# 报告（第一版）";
  try {
    mkdirSync(out, { recursive: true });

    // 对照组：权限正常时这次写入是成功的
    {
      const session = await launch(home, { HIBOT_MOCK_SCRIPT: writeScript("out/report.md", first) });
      await say(session.win, "写一份报告到 out/report.md");
      await expect(session.win.locator("[data-testid=tool-card]").locator(".tool__status")).toHaveText("完成", {
        timeout: 30_000,
      });
      expect(readFileSync(target, "utf8")).toBe(first);
      await session.app.close();
    }

    denyWrite(out);

    {
      const session = await launch(home, { HIBOT_MOCK_SCRIPT: writeScript("out/report.md", "# 报告（第二版）") });
      const { win } = session;
      await say(win, "再写一版报告");

      // 失败必须是看得见的状态：不是永远转圈，也不是白屏
      const card = win.locator("[data-testid=tool-card]").last();
      await expect(card.locator(".tool__status")).toHaveText("失败", { timeout: 30_000 });
      await expect(win.locator("[data-testid=composer]")).toBeVisible();
      // 写不进去就等于没写：旧内容逐字节还在，不会被截断成 0 字节
      expect(readFileSync(target, "utf8")).toBe(first);

      // 回合照样收尾：卡在那里才叫"静默失败"
      const unfinished = sql<{ n: number }>(
        home,
        "SELECT COUNT(*) AS n FROM messages WHERE role = 'assistant' AND completed_at IS NULL",
      );
      expect(unfinished[0]?.n).toBe(0);
      await session.app.close();
    }

    allowWrite(out);

    // 库没坏：重启后两条历史都在（第一句回答完、第二句失败但也在）
    {
      const session = await launch(home, { HIBOT_MOCK_SCRIPT: "echo" });
      const { win } = session;
      await expect(win.locator("[data-testid=user-text]")).toHaveCount(2, { timeout: 30_000 });
      await expect(win.locator("[data-testid=bot-text]").first()).toBeVisible();
      await session.app.close();
    }

    const audit = sql<{ outcome: string }>(home, "SELECT outcome FROM tool_audit ORDER BY created_at ASC");
    // 一次成功、一次失败：失败确实是权限造成的，不是工具本来就不工作
    expect(audit.map((row) => row.outcome)).toEqual(["ok", "error"]);
  } finally {
    cleanup(home);
  }
});

/**
 * 场景 4 之二：库本身写不进去。
 *
 * 磁盘满时最先炸的其实是这里——宿主连自己那条用户消息都存不下去。Windows 上没有满盘可造，
 * 于是从测试进程对同一个库文件开一个写事务（BEGIN IMMEDIATE）把写者挡住：对宿主来说，
 * 这与"盘满了、写不进去"是同一条错误路径（SQLite 等满 busy_timeout 后抛错）。
 *
 * 要验的是：用户看得见失败（不是白屏、不是装着已经发出去了），而且库里没有被写坏。
 */
test("库写不进去：错误必须看得见，重启后历史还在", async () => {
  // 整跑 40+ 分钟后机器变慢，这三条要走多次启动与 20 秒级等待：给足时间（断言不变）
  test.slow();
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-crash-dbfull-"));
  try {
    const session = await launch(home, { HIBOT_MOCK_SCRIPT: "echo" });
    const { win } = session;
    await say(win, "第一句话");
    await expect(win.locator("[data-testid=user-text]")).toHaveText("第一句话", { timeout: 30_000 });
    await expect(win.locator("[data-testid=bot-text]").first()).toContainText("第一句话");

    /*
     * 在线状态要在**抢锁之前**确认。
     *
     * 锁住写库之后，宿主自己的 SSE 心跳/初始事件如果碰到库就会卡到 busy_timeout，
     * 界面的连接指示会掉到「未连接」——那时 send() 会把消息排进待发队列、一个请求都不发，
     * 这条用例的前提（"宿主收到了请求、只是写不进去"）就不成立了。
     * 所以这里验证的是"抢锁前是好的"，抢锁后不再强求在线。
     */
    await expect(win.locator(".pill")).toHaveText(/已连接/, { timeout: 30_000 });

    // 抢住写锁：WAL 下读不受影响，写者会一直等到 busy_timeout(5s) 才失败
    const blocker = new DatabaseSync(join(home, "hibot.db"));
    blocker.exec("PRAGMA busy_timeout = 5000");
    blocker.exec("BEGIN IMMEDIATE");
    try {
      /*
       * 用页面里的 MutationObserver 记"错误条出现过没有"，而不是断言它 40 秒后还在。
       *
       * 为什么：错误条是**瞬时**的 UI，它可能因为后续任何一次 reset（重连后重拉历史、
       * 切会话、重试成功）被清掉——那都属于"那一刻之后"的事。用 toBeVisible 等 40 秒
       * 等于把"用户当时看见了"偷换成"40 秒后还挂着"，于是整跑（机器更忙、时序不同）
       * 会红、单跑不红。这里要验的是**失败被说出来过**，用观察者记录才是它的本意。
       *
       * 顺带记下它消失时的时刻：如果它被"与连接无关的东西"擦掉，那就是另一个缺陷
       * （本轮已修掉重连无条件 clear_error 那一条），这里保留证据便于下次看。
       */
      await win.evaluate(() => {
        const log: { text: string; at: number; gone: number | null }[] = [];
        (window as unknown as { __errLog: typeof log }).__errLog = log;
        // 内联读取：这段跑在页面里（evaluate 的函数体被序列化注入渲染进程），
        // 外部作用域一概不可见；而在里面定义小函数又会撞 unicorn/consistent-function-scoping
        let current: { text: string; at: number; gone: number | null } | null = null;
        new MutationObserver(() => {
          const now =
            document.querySelector("[data-testid=error-bar]")?.textContent?.trim() ?? null;
          if (now !== null && now !== "") {
            if (current === null) {
              current = { text: now, at: performance.now(), gone: null };
              log.push(current);
            } else {
              current.text = now;
            }
          } else if (current !== null) {
            current.gone = performance.now();
            current = null;
          }
        }).observe(document.body, { childList: true, subtree: true, characterData: true });
      });

      /*
       * 记下这一次发消息的 HTTP 结果。
       *
       * 这条用例要区分两种"没看到错误条"：宿主压根没收到请求（测试没发出去），
       * 还是宿主报了 500 而界面没说（那才是产品缺陷）。没有这个记录，
       * 两者在失败信息里长得一模一样。
       */
      const posts: number[] = [];
      win.on("response", (res) => {
        if (res.request().method() === "POST" && res.url().includes("/messages")) posts.push(res.status());
      });

      await say(win, "第二句话：这时候写不进去");

      // 等到"出现过"为止（不是"现在还在"）
      await expect
        .poll(
          async () =>
            win.evaluate(() => (window as unknown as { __errLog?: { text: string }[] }).__errLog?.length ?? 0),
          {
            timeout: 40_000,
            message: "错误条一次都没出现过：失败被静默了",
          },
        )
        .toBeGreaterThan(0)
        .catch(async (error: unknown) => {
          // 失败时把"到底发出去没有"打出来，省得下次还要再猜一轮
          console.log("[crash] 本次 POST /messages 的响应状态：", JSON.stringify(posts));
          const rows = sql<{ role: string; n: number }>(
            home,
            "SELECT role, COUNT(*) AS n FROM messages GROUP BY role",
          );
          console.log("[crash] 库里消息行数：", JSON.stringify(rows));
          throw error;
        });

      const log = await win.evaluate(
        () => (window as unknown as { __errLog?: { text: string; at: number; gone: number | null }[] }).__errLog ?? [],
      );
      console.log("[crash] 错误条出现记录：", JSON.stringify(log));
      const text = log[0]?.text ?? "";
      // 有话说就行：具体文案是翻译问题，空白错误条等于什么都没告诉用户
      expect(text.length, "错误条是空的").toBeGreaterThan(0);
      // 界面还活着：白屏/崩渲染器都不会有输入框
      await expect(win.locator("[data-testid=composer]")).toBeVisible();
      /*
       * 这里**不**断言 .pill 已连接：此刻写库还被外部锁着，宿主自己的 SSE 心跳/事件
       * 一旦碰库就会卡到 busy_timeout，连接指示掉成「未连接」是这条用例自己造成的。
       * 在线状态在抢锁前已经验过（见上面那段注释），这里只关心"界面没白屏、错误说出来了"。
       */
    } finally {
      blocker.exec("ROLLBACK");
      blocker.close();
    }

    // 没写进去就是没写进去：不留半条消息（用户消息一条、助手回复一条）
    const counts = sql<{ role: string; n: number }>(home, "SELECT role, COUNT(*) AS n FROM messages GROUP BY role");
    expect(counts).toEqual(
      expect.arrayContaining([
        { role: "user", n: 1 },
        { role: "assistant", n: 1 },
      ]),
    );
    expect(sql<{ n: number }>(home, "SELECT COUNT(*) AS n FROM messages WHERE role = 'user'")[0]?.n).toBe(1);

    await session.app.close();

    // 库没坏：重启后第一句还在
    {
      const again = await launch(home, { HIBOT_MOCK_SCRIPT: "echo" });
      await expect(again.win.locator("[data-testid=user-text]")).toHaveText("第一句话", { timeout: 30_000 });
      await again.app.close();
    }
  } finally {
    cleanup(home);
  }
});
/**
 * 场景 5：重复副作用计数 —— exactly-once 最硬的一测。
 *
 * 做法：让模型跑一条"先写一个 x、再故意拖 4 秒"的命令，在 x 已经落盘、命令还没结束
 * 的时候真杀进程。这时候宿主的现场是：审批已批准、命令真的执行过、但断点还没被消费
 * （断点是在工具执行完、审计写完**之后**才删的）。重启后恢复链看到"已批准 + 断点还在"，
 * 它会再执行一次 —— 于是文件里有两个 x。
 *
 * **这一条是已知缺陷，不是断言写错**：宿主的"执行命令"和"记账（审计 + 消费断点）"
 * 不是原子的，中间被杀就只能二选一——要么漏执行（用户的事没人做），要么重复执行
 * （用户的命令跑两遍）。现在的选择是后者，理由是"宁可多跑一次也别把用户托付的事弄丢"。
 * 对 run_command 这类有副作用的操作，这是 at-least-once 而不是 exactly-once。
 *
 * 真想做到 exactly-once 得给每条命令一个幂等键、由工作区里的执行日志去重（或者把
 * 命令也做成可恢复的事务日志）。那是协议级改动，不在这一轮。
 */
const APPEND_SCRIPT = `const { appendFileSync } = require("node:fs");
// 副作用先发生：x 一落盘，这一刀就有意义了
appendFileSync("count.txt", "x");
// 再拖 4 秒：把"写完了但命令还没结束"这个窗口撑大，让"在窗口里杀进程"变成确定的事，
// 而不是碰运气。真实命令（构建、下载、批处理）动辄几十秒，这个窗口本来就很宽。
setTimeout(() => {}, 4000);
`;

/** 命中"递归删除必须确认"这条规则，但目标不存在，所以除了计数文件什么都不会被删 */
const RECURSIVE_LOOKING = process.platform === "win32" ? "del /s /q nothing-here" : "rm -rf nothing-here";

test("重复副作用：命令类操作可能被执行两次（已知 at-least-once）", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-crash-exactly-once-"));
  const workspace = join(home, "workspace");
  const counter = join(workspace, "count.txt");
  const command = `node append-x.js && ${RECURSIVE_LOOKING}`;
  try {
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "append-x.js"), APPEND_SCRIPT, "utf8");

    {
      const session = await launch(home, {
        HIBOT_MOCK_SCRIPT: `tool_call:run_command:${JSON.stringify({ command })}`,
      });
      await say(session.win, "跑一下统计");
      const card = session.win.locator("[data-testid=approval-card]");
      await expect(card).toBeVisible({ timeout: 30_000 });
      await card.locator("[data-testid=approval-once]").click();

      // 等到 x 真的落盘（命令开始执行了），立刻下刀
      await expect.poll(() => (existsSync(counter) ? readFileSync(counter, "utf8") : ""), { timeout: 30_000 }).toBe("x");
      await hardKill(session);
    }

    // 现场：命令执行过一次，但断点还在（宿主的记账还没发生）
    expect(readFileSync(counter, "utf8")).toBe("x");
    expect(sql<{ n: number }>(home, "SELECT COUNT(*) AS n FROM turn_journal")[0]?.n).toBe(1);
    expect(sql<{ n: number }>(home, "SELECT COUNT(*) AS n FROM tool_audit")[0]?.n).toBe(0);

    {
      const session = await launch(home, { HIBOT_MOCK_SCRIPT: "echo" });

      /**
       * 第二个 x = 重复执行。**这不是断言错，是产品现在的行为**
       * （见文件头这段的说明）。如果将来改成 exactly-once，这里就要反过来断言只到 1，
       * 那时改的是语义，不是让测试迁就实现。
       */
      await expect.poll(() => readFileSync(counter, "utf8"), { timeout: 60_000 }).toBe("xx");

      // 恢复这一趟会跑完并收尾：断点被消费、审计补上一条
      await expect
        .poll(() => sql<{ n: number }>(home, "SELECT COUNT(*) AS n FROM turn_journal").at(0)?.n ?? 1, {
          timeout: 60_000,
        })
        .toBe(0);
      /**
       * 记账与执行对不上，正是 at-least-once 的形状：
       * 命令真的跑了两次，审计只有一条（被杀的那次没来得及记，恢复的那次记了）。
       */
      expect(readFileSync(counter, "utf8")).toBe("xx");
      const audit = sql<{ tool_name: string; outcome: string }>(home, "SELECT tool_name, outcome FROM tool_audit");
      expect(audit.map((row) => row.tool_name)).toEqual(["run_command"]);
      /*
       * 收尾之后不许还有"未完成"的回复：恢复跑完了就该是完成态。
       *
       * 用 poll 而不是立即断言：断点被消费（`turn_journal` 清零）与消息写
       * `completed_at` 是**两处独立写入**，中间有一个窗口。整跑时前面几条断言
       * 恰好把时间挤掉就绿，机器忙一点就红——而红的信息（"还有 1 条未完成"）
       * 看起来像"恢复没跑完"，其实只是读得太早。
       *
       * 60 秒还没更新才是真的缺陷（恢复路径没收尾），那时这条会明确超时。
       */
      await expect
        .poll(
          () =>
            sql<{ n: number }>(
              home,
              "SELECT COUNT(*) AS n FROM messages WHERE role = 'assistant' AND completed_at IS NULL",
            ).at(0)?.n ?? 1,
          { timeout: 60_000, message: "恢复跑完之后应没有未完成的回复" },
        )
        .toBe(0);
      await session.app.close();
    }
  } finally {
    cleanup(home);
  }
});
/**
 * 场景 1 的另一半：死在工具调用中间。
 *
 * 没有审批的命令（默认放行）不会写断点，所以进程一死，这一轮就真的没了——没有任何
 * 机制会把它接上。留下的是两样东西：一张永远"运行中"的工具卡，和一条没写完的助手回复。
 *
 * 工具卡必须被启动修补成失败（判定见 crash-safety），否则它会在历史里一直转圈：
 * 用户重启十次，看到的都是"它还在干活"，这是最像功能的一条谎。
 * 助手那条则**保持未完成**——它确实没写完，标成完成就再也点不动「重新生成」。
 */
test("死在工具调用中间：工具卡被标成中断，命令不会被偷偷重跑", async () => {
  const home = mkdtempSync(join(tmpdir(), "hibot-e2e-crash-toolcall-"));
  const workspace = join(home, "workspace");
  const counter = join(workspace, "count.txt");
  try {
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "append-x.js"), APPEND_SCRIPT, "utf8");

    {
      // 只跑 node，没有删东西 —— 默认放行，不弹审批，也就没有断点
      const session = await launch(home, { HIBOT_MOCK_SCRIPT: `tool_call:run_command:${JSON.stringify({ command: "node append-x.js" })}` });
      await say(session.win, "跑一下统计");
      await expect(session.win.locator("[data-testid=tool-card]").locator(".tool__status")).toHaveText("运行中", {
        timeout: 30_000,
      });
      await expect.poll(() => (existsSync(counter) ? readFileSync(counter, "utf8") : ""), { timeout: 30_000 }).toBe("x");
      await hardKill(session);
    }

    // 印证前提：没有断点，所以没人会替这一轮收尾
    expect(sql<{ n: number }>(home, "SELECT COUNT(*) AS n FROM turn_journal")[0]?.n).toBe(0);

    {
      const session = await launch(home, { HIBOT_MOCK_SCRIPT: "echo" });
      const { win } = session;
      // 启动修补：卡从"运行中"改成"失败"，并且说清是应用被关掉了
      const card = win.locator("[data-testid=tool-card]").first();
      await expect(card.locator(".tool__status")).toHaveText("失败", { timeout: 30_000 });
      await expect(card).toContainText("应用在调用过程中被关闭");
      // 界面不再有任何地方假装还在输入
      await expect(win.locator(".caret")).toHaveCount(0);
      await session.app.close();
    }

    // 没有断点就没有重跑：命令只执行过一次（这条和场景 5 正好互为对照）
    expect(readFileSync(counter, "utf8")).toBe("x");
    const cards = sql<{ content: string }>(home, "SELECT content FROM message_parts WHERE kind = 'tool_call'");
    const card = JSON.parse(cards[0]?.content ?? "{}") as { status?: string; toolName?: string };
    expect(card).toMatchObject({ status: "error", toolName: "run_command" });
    // 助手那条仍然未完成：它真的没写完，标成完成会让「重新生成」永久 409
    const assistant = sql<{ completed_at: number | null }>(
      home,
      "SELECT completed_at FROM messages WHERE role = 'assistant'",
    );
    expect(assistant[0]?.completed_at).toBeNull();
  } finally {
    cleanup(home);
  }
});
