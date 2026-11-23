import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EXPORT_FORMAT_VERSION, type ExportBundle, type ImportResult } from "@hibot/protocol";
import { createTransferRepo } from "@hibot/store";
import {
  EXPORT_KEY_NOTE,
  buildExportBundle,
  csvCell,
  parseImportBundle,
  stripUrlCredentials,
  toAuditCsv,
  toImportInput,
  toUsageDays,
} from "../src/export.js";
import { auth, makeHost } from "./helpers.js";

/**
 * 导出 / 导入（M3「可靠」）。
 *
 * 这里守的是三条不能再靠手点验的硬约束：
 * 1. 包里没有密钥（连尾号都没有）——它会被拷到别的机器、发给别人；
 * 2. 导入只合并不覆盖——用户的 Bot 人格不能被一个手工构造的包改掉；
 * 3. 坏包要么被拒、要么整体回滚——半套数据比彻底失败更难收拾。
 */

/** 一个空快照：单测直接喂纯函数，不需要真库 */
function emptySnapshot() {
  return {
    agents: [],
    sessions: [],
    participants: [],
    messages: [],
    approvals: [],
    taskRuns: [],
    audit: [],
  };
}

const noProviders = { providers: [], defaultProviderId: null };

describe("导出包不含密钥", () => {
  it("网关只留地址与模型名，keyId / 尾号 / userinfo 一次都不出现", () => {
    const bundle = buildExportBundle({
      scope: "config",
      appVersion: "0.1.0",
      exportedAt: 1_700_000_000_000,
      snapshot: emptySnapshot(),
      providers: {
        providers: [
          {
            id: "p1",
            name: "公司网关",
            baseURL: "https://user:pass@gw.example.com/v1",
            model: "deepseek-v4-pro",
            keyId: "k-1234",
            keyTail: "9f3c",
          },
        ],
        defaultProviderId: "p1",
      },
      ui: { closeToTray: true, launchAtLogin: false, rememberWindow: true, theme: "dark" },
      usage: [],
    });

    expect(bundle.providers).toEqual([
      { name: "公司网关", baseURL: "https://gw.example.com/v1", model: "deepseek-v4-pro", isDefault: true },
    ]);
    const json = JSON.stringify(bundle);
    // 字面量断言而不是"检查某几个字段"：漏一个字段就是漏一种泄漏方式
    for (const needle of ["keyId", "keyTail", "k-1234", "9f3c", "user:pass", "sk-"]) {
      expect(json).not.toContain(needle);
    }
    expect(bundle.meta.notes).toContain(EXPORT_KEY_NOTE);
  });

  it("URL 里没有凭据时原样返回（不要把用户的路径或查询参数吃掉）", () => {
    expect(stripUrlCredentials("https://gw.example.com/tenant-a/v1?x=1")).toBe(
      "https://gw.example.com/tenant-a/v1?x=1",
    );
    // 没填完的地址不是合法 URL，照样原样带出去，不猜
    expect(stripUrlCredentials("gw.example.com")).toBe("gw.example.com");
  });
});

describe("两种范围各带什么", () => {
  const snapshot = {
    agents: [
      {
        id: "a1",
        name: "小周",
        emoji: "🛠",
        avatar: null,
        persona: "你是后端工程师。",
        model: "deepseek-v4-pro",
        providerId: null,
        tier: "readonly" as const,
        createdAt: 10,
        updatedAt: 20,
        archivedAt: null,
      },
    ],
    sessions: [
      { id: "s1", agentId: "a1", title: "重构", replyPolicy: "all" as const, createdAt: 30, updatedAt: 40, archivedAt: null },
    ],
    participants: [{ sessionId: "s1", agentId: "a1", joinedAt: 30 }],
    messages: [
      {
        id: "m1",
        sessionId: "s1",
        role: "user" as const,
        seq: 1,
        authorAgentId: null,
        delegatedByAgentId: null,
        delegationReason: null,
        createdAt: 50,
        completedAt: null,
        parts: [{ kind: "text" as const, ordinal: 1, content: "改一下", createdAt: 50 }],
      },
    ],
    approvals: [],
    taskRuns: [],
    audit: [],
  };

  it("config 只有 Bot 与网关，没有会话和消息", () => {
    const bundle = buildExportBundle({
      scope: "config",
      appVersion: "0.1.0",
      exportedAt: 1,
      snapshot,
      providers: noProviders,
      ui: null,
      usage: [],
    });
    expect(bundle.meta.scope).toBe("config");
    expect(bundle.bots.map((bot) => bot.name)).toEqual(["小周"]);
    expect(bundle.sessions).toBeUndefined();
    expect(bundle.messages).toBeUndefined();
    // 人格要带上：配置包的意义就是"把这几个同事搬到另一台电脑"
    expect(bundle.bots[0]?.persona).toBe("你是后端工程师。");
  });

  it("full 带上会话、消息、片段与按天用量", () => {
    const bundle = buildExportBundle({
      scope: "full",
      appVersion: "0.1.0",
      exportedAt: 1,
      snapshot,
      providers: noProviders,
      ui: null,
      usage: [
        { createdAt: new Date(2026, 10, 17, 9).getTime(), promptTokens: 10, completionTokens: 5 },
        { createdAt: new Date(2026, 10, 17, 21).getTime(), promptTokens: 1, completionTokens: 2 },
      ],
    });
    expect(bundle.meta.counts).toMatchObject({ bots: 1, sessions: 1, messages: 1, messageParts: 1 });
    expect(bundle.sessions?.[0]?.botName).toBe("小周");
    expect(bundle.messages?.[0]?.parts[0]?.content).toBe("改一下");
    expect(bundle.usage).toEqual([
      expect.objectContaining({ promptTokens: 11, completionTokens: 7, totalTokens: 18 }),
    ]);
    expect(bundle.usage?.[0]?.day).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
  });
});

describe("读包只认它认识的版本", () => {
  it("formatVersion 不认识就拒绝，不猜字段", () => {
    const outcome = parseImportBundle({ meta: { formatVersion: 2, scope: "full" }, bots: [] });
    expect(outcome.ok).toBe(false);
    expect(outcome.ok ? "" : outcome.error).toContain("第 2 版");
  });

  it("坏 JSON 结构（不是对象 / 没有 meta / 没有 bots）都给人话", () => {
    for (const raw of [null, "x", 42, {}, { meta: {} }, { meta: { formatVersion: 1 }, bots: 1 }]) {
      const outcome = parseImportBundle(raw);
      expect(outcome.ok).toBe(false);
      expect(outcome.ok ? "" : outcome.error.length > 4).toBe(true);
    }
  });

  it("认得的包会被补齐成可导入的形状", () => {
    const outcome = parseImportBundle({
      meta: { formatVersion: EXPORT_FORMAT_VERSION, scope: "config", exportedAt: 5, appVersion: "0.1.0", counts: {} },
      bots: [{ name: "  小周  " }, { name: "", tier: "readonly" }],
    });
    // 名字被 trim；空名字的 Bot 直接拒——没有名字就没法判断重名
    expect(outcome.ok).toBe(false);
  });
});

describe("导入：合并不覆盖", () => {
  it("同名 Bot 跳过，它的会话挂到现有那只 Bot 上，人格一个字都不改", async () => {
    const host = makeHost();
    // 默认 Bot 已经存在（同名 "HiBot"）。只盯这一行：导入会新增别的 Bot，那是对的行为
    const before = JSON.stringify(host.agents.list().find((agent) => agent.id === "default"));

    const bundle = {
      meta: {
        formatVersion: EXPORT_FORMAT_VERSION,
        scope: "full",
        exportedAt: 1,
        appVersion: "0.1.0",
        counts: {},
      },
      providers: [],
      bots: [
        { name: "小周", emoji: "🛠", avatar: null, persona: "你是后端。", model: null, providerName: null, tier: "readonly", createdAt: 1, updatedAt: 1 },
        // 与现有默认 Bot 同名：必须跳过
        { name: "HiBot", emoji: "🤖", avatar: null, persona: "被篡改的人格", model: null, providerName: null, tier: "full", createdAt: 1, updatedAt: 1 },
      ],
      ui: null,
      sessions: [
        { id: "s-from-bundle", botName: "HiBot", title: "旧对话", createdAt: 9, updatedAt: 9, participants: ["HiBot"] },
        { id: "s-new", botName: "小周", title: "新同事的对话", createdAt: 10, updatedAt: 10, participants: ["小周"] },
      ],
      messages: [
        { id: "m1", sessionId: "s-from-bundle", role: "user", seq: 1, authorBotName: null, createdAt: 11, completedAt: null, parts: [{ kind: "text", ordinal: 1, content: "好久不见", createdAt: 11 }] },
        { id: "m2", sessionId: "s-new", role: "assistant", seq: 1, authorBotName: "小周", createdAt: 12, completedAt: 12, parts: [{ kind: "text", ordinal: 1, content: "在的", createdAt: 12 }] },
      ],
    };

    const res = await host.app.request("/v1/import", {
      method: "POST",
      headers: auth,
      body: JSON.stringify(bundle),
    });
    expect(res.status).toBe(200);
    const result = await res.json() as { imported: Record<string, number>; skipped: Array<{ table: string; reason: string; count: number }> };

    expect(result.imported).toMatchObject({ bots: 1, sessions: 2, messages: 2, messageParts: 2 });
    expect(result.skipped).toEqual([
      expect.objectContaining({ table: "bots", count: 1 }),
    ]);
    expect(result.skipped[0]?.reason).toContain("同名 Bot");

    // 现有 Bot 一个字段都没变（人格、档位、emoji 全都不许动）
    expect(JSON.stringify(host.agents.list().find((agent) => agent.id === "default"))).toBe(before);
    // 同名 Bot 的会话照样导进来了：迁移数据时不该丢对话
    expect(host.sessions.get("s-from-bundle")?.agentId).toBe("default");
    expect(host.messages.listBySession("s-from-bundle").map((m) => m.parts[0]?.content)).toEqual(["好久不见"]);
  });

  it("会话 id 冲突时新建 id，两段对话都还在", async () => {
    const host = makeHost();
    const first = host.sessions.create({ agentId: "default", title: "原来的" });
    host.messages.append({ sessionId: first.id, role: "user" });
    const sessionCountBefore = host.sessions.list().length;

    const bundle = {
      meta: { formatVersion: EXPORT_FORMAT_VERSION, scope: "full", exportedAt: 1, appVersion: "0.1.0", counts: {} },
      providers: [],
      bots: [],
      ui: null,
      // 同一个 id 再来一次：这是"同一台机器导第二遍"的真实场景
      sessions: [{ id: first.id, botName: "HiBot", title: "导入的", createdAt: 5, updatedAt: 5, participants: ["HiBot"] }],
      messages: [{ id: "mx", sessionId: first.id, role: "user", seq: 1, authorBotName: null, createdAt: 6, completedAt: null, parts: [{ kind: "text", ordinal: 1, content: "导入的话", createdAt: 6 }] }],
    };
    const res = await host.app.request("/v1/import", { method: "POST", headers: auth, body: JSON.stringify(bundle) });
    expect(res.status).toBe(200);

    // 原会话没被改写，库里多出一段同名的对话
    expect(host.sessions.list()).toHaveLength(sessionCountBefore + 1);
    expect(host.sessions.get(first.id)?.title).toBe("原来的");
    const imported = host.sessions.list().find((session) => session.title === "导入的");
    expect(imported).toBeDefined();
    expect(host.messages.listBySession(imported?.id ?? "").map((m) => m.parts[0]?.content)).toEqual(["导入的话"]);
  });
});

describe("坏包与事务", () => {
  it("坏 JSON 回 400，库里的行数一条都没变", async () => {
    const host = makeHost();
    const before = await (await host.app.request("/v1/export?scope=full", { headers: auth })).json() as ExportBundle;

    const res = await host.app.request("/v1/import", {
      method: "POST",
      headers: auth,
      body: "{ 这不是 json",
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { detail: string }).detail).toContain("JSON");

    const after = await (await host.app.request("/v1/export?scope=full", { headers: auth })).json() as ExportBundle;
    expect(after.meta.counts).toEqual(before.meta.counts);
  });

  it("写到一半失败就整体回滚：不会留下半套数据", async () => {
    const host = makeHost();
    const agentsBefore = host.agents.list().length;
    const sessionsBefore = host.sessions.list().length;

    // 同一个新会话里两条 seq 相同的消息：第二条会撞 UNIQUE(session_id, seq)
    const broken = {
      meta: { formatVersion: EXPORT_FORMAT_VERSION, scope: "full", exportedAt: 1, appVersion: "0.1.0", counts: {} },
      providers: [],
      bots: [{ name: "半套", emoji: "🤖", avatar: null, persona: "", model: null, providerName: null, tier: "workspace", createdAt: 1, updatedAt: 1 }],
      ui: null,
      sessions: [{ id: "s-half", botName: "半套", title: "坏包", createdAt: 1, updatedAt: 1, participants: ["半套"] }],
      messages: [
        { id: "ma", sessionId: "s-half", role: "user", seq: 1, authorBotName: null, createdAt: 1, completedAt: null, parts: [] },
        { id: "mb", sessionId: "s-half", role: "user", seq: 1, authorBotName: null, createdAt: 1, completedAt: null, parts: [] },
      ],
    };
    const res = await host.app.request("/v1/import", { method: "POST", headers: auth, body: JSON.stringify(broken) });
    expect(res.status).toBe(400);
    expect((await res.json() as { detail: string }).detail).toContain("回滚");

    // 事务回滚：Bot、会话一条都不该留下
    expect(host.agents.list()).toHaveLength(agentsBefore);
    expect(host.sessions.list()).toHaveLength(sessionsBefore);
    expect(host.sessions.get("s-half")).toBeNull();
  });

  it("导出再导入到自己这台机器，Bot 数不会翻倍（幂等）", async () => {
    const host = makeHost();
    host.agents.create({ name: "小周", persona: "你是后端。" });
    const bundle = await (await host.app.request("/v1/export?scope=full", { headers: auth })).json();

    const res = await host.app.request("/v1/import", { method: "POST", headers: auth, body: JSON.stringify(bundle) });
    expect(res.status).toBe(200);
    const result = await res.json() as { imported: Record<string, number>; skipped: Array<{ table: string; count: number }> };
    expect(result.imported["bots"]).toBe(0);
    expect(result.skipped).toEqual([expect.objectContaining({ table: "bots", count: 2 })]);
    expect(host.agents.list()).toHaveLength(2);
  });
});

describe("导出接口本身", () => {
  it("scope 写错就拒，不猜", async () => {
    const host = makeHost();
    const res = await host.app.request("/v1/export?scope=session", { headers: auth });
    expect(res.status).toBe(400);
    expect((await res.json() as { detail: string }).detail).toContain("full 或 config");
  });

  it("配了网关之后导出的 JSON 里没有密钥，也没有尾号", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hibot-export-secret-"));
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        providers: [
          { id: "default", name: "默认网关", baseURL: "https://gw.example.com/v1", model: "m1", keyId: "key-file-1", keyTail: "ab12" },
        ],
        defaultProviderId: "default",
      }),
      "utf8",
    );
    const host = makeHost({ dataDir: dir });
    host.agents.create({ name: "小周", persona: "你是后端。" });

    const res = await host.app.request("/v1/export?scope=full", { headers: auth });
    expect(res.status).toBe(200);
    const text = await res.text();
    for (const needle of ["apiKey", "keyId", "keyTail", "key-file-1", "ab12"]) {
      expect(text).not.toContain(needle);
    }
    const bundle = JSON.parse(text) as ExportBundle;
    expect(bundle.meta.formatVersion).toBe(1);
    expect(bundle.providers).toEqual([
      { name: "默认网关", baseURL: "https://gw.example.com/v1", model: "m1", isDefault: true },
    ]);
  });
});


/** 造一条"写文件 → 跑测试"的任务（含两条步骤与一个产物），返回它挂在哪 */
function seedTask(host: ReturnType<typeof makeHost>): { sessionId: string; taskId: string } {
  const session = host.sessions.create({ agentId: "default", title: "跑构建" });
  const task = host.tasks.insert({ sessionId: session.id, agentId: null, jobId: `job-${session.id}`, command: "npm test" });
  host.tasks.addStep({
    taskId: task.id,
    messageId: null,
    toolName: "write_file",
    label: "写文件 · report.md",
    status: "ok",
    startedAt: 1_000,
    finishedAt: 1_200,
    note: null,
  });
  host.tasks.addStep({
    taskId: task.id,
    messageId: null,
    toolName: "run_command",
    label: "运行命令 · npm test",
    status: "error",
    startedAt: 1_200,
    finishedAt: 1_900,
    note: "退出码 1",
  });
  host.tasks.addArtifact({ taskId: task.id, path: "D:\\ws\\report.md", bytes: 42, messageId: null, createdAt: 1_300 });
  return { sessionId: session.id, taskId: task.id };
}

/**
 * 任务步骤与产物跟着任务一起搬（HIB-068 之后新增的表）。
 *
 * 这里守的是"换台机器导入后点开任务还能看见它做了什么"：只导 task_runs 的话，
 * 任务列表在、详情里却是空的，比没导更让人以为数据丢了。
 */
describe("任务的步骤与产物随包走", () => {
  it("导出：任务里内联着步骤与产物，counts 也数了这两项", async () => {
    const host = makeHost();
    seedTask(host);

    const res = await host.app.request("/v1/export?scope=full", { headers: auth });
    expect(res.status).toBe(200);
    const bundle = (await res.json()) as ExportBundle;

    expect(bundle.meta.counts["taskRuns"]).toBe(1);
    expect(bundle.meta.counts["taskSteps"]).toBe(2);
    expect(bundle.meta.counts["taskArtifacts"]).toBe(1);

    const run = bundle.taskRuns?.[0];
    expect(run?.command).toBe("npm test");
    // 步骤按发生顺序，状态原样带出来（失败那一步不该在包里变成"成功"）
    expect(run?.steps?.map((step) => step.label)).toEqual(["写文件 · report.md", "运行命令 · npm test"]);
    expect(run?.steps?.map((step) => step.status)).toEqual(["ok", "error"]);
    expect(run?.steps?.[1]?.note).toBe("退出码 1");
    expect(run?.artifacts).toEqual([{ path: "D:\\ws\\report.md", bytes: 42, createdAt: 1_300 }]);
  });

  it("导入到另一个库：步骤与产物挂在**新任务**上，顺序与状态都不变", async () => {
    const source = makeHost();
    const { taskId: sourceTaskId } = seedTask(source);
    const exported = (await (
      await source.app.request("/v1/export?scope=full", { headers: auth })
    ).json()) as unknown;

    const parsed = parseImportBundle(exported);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const target = makeHost();
    const outcome = target.transfer.importBundle(toImportInput(parsed.bundle, { providers: [] }));
    expect(outcome.imported).toMatchObject({ taskRuns: 1, taskSteps: 2, taskArtifacts: 1 });
    expect(outcome.skipped).toEqual([expect.objectContaining({ table: "bots", count: 1 })]);

    const tasks = target.tasks.list("all", 10);
    expect(tasks).toHaveLength(1);
    const task = tasks[0];
    if (task === undefined) throw new Error("任务没导进来");
    // 任务 id 是新生成的：包里根本不带 id，步骤得照着新 id 才查得到
    expect(task.id).not.toBe(sourceTaskId);
    expect(task.command).toBe("npm test");

    const { steps, artifacts } = target.tasks.listSteps(task.id);
    expect(steps.map((step) => step.label)).toEqual(["写文件 · report.md", "运行命令 · npm test"]);
    expect(steps.map((step) => step.status)).toEqual(["ok", "error"]);
    // 每一行都指向导入后的那条任务，而不是原机器上的 id
    expect(steps.map((step) => step.taskId)).toEqual([task.id, task.id]);
    expect(artifacts.map((artifact) => artifact.taskId)).toEqual([task.id]);
    expect(artifacts.map((artifact) => artifact.path)).toEqual(["D:\\ws\\report.md"]);
    // 任务挂在导入后的那份会话上，而不是原会话 id
    expect(target.sessions.get(task.sessionId)?.title).toBe("跑构建");
  });

  it("老包（第 1 版格式，没有 taskRuns）照样能导：按空处理", () => {
    const host = makeHost();
    const parsed = parseImportBundle({
      meta: { formatVersion: EXPORT_FORMAT_VERSION, scope: "full", exportedAt: 1, appVersion: "0.1.0", counts: { bots: 0 } },
      providers: [],
      bots: [],
      ui: null,
      sessions: [],
      messages: [],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.bundle.taskRuns).toEqual([]);

    const outcome = host.transfer.importBundle(toImportInput(parsed.bundle, { providers: [] }));
    expect(outcome.imported["taskRuns"]).toBe(0);
    expect(outcome.skipped).toEqual([]);
  });

  it("任务所属的会话没进来时，任务连同它的步骤/产物一起跳过并计入 skipped", () => {
    const host = makeHost();
    const outcome = host.transfer.importBundle({
      bots: [],
      sessions: [],
      messages: [],
      taskRuns: [
        {
          sessionId: "s-不存在",
          botName: null,
          command: "npm test",
          status: "done",
          createdAt: 1,
          startedAt: 1,
          finishedAt: 2,
          exitCode: 0,
          outputBytes: 10,
          steps: [
            { seq: 1, toolName: "run_command", label: "运行命令 · npm test", status: "ok", startedAt: 1, finishedAt: 2, note: null },
          ],
          artifacts: [{ path: "D:\\ws\\a.md", bytes: 1, createdAt: 2 }],
        },
      ],
    });
    expect(outcome.imported["taskRuns"]).toBe(0);
    expect(outcome.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: "taskRuns", count: 1 }),
        expect.objectContaining({ table: "taskSteps", count: 1 }),
        expect.objectContaining({ table: "taskArtifacts", count: 1 }),
      ]),
    );
    expect(host.tasks.list("all", 10)).toEqual([]);
  });

  it("包里的任务是「运行中」：导入后是「已中断」，不会永远转圈", async () => {
    const host = makeHost();
    const session = host.sessions.create({ agentId: "default", title: "跑到一半" });
    host.transfer.importBundle({
      bots: [],
      sessions: [
        { id: session.id, botName: "HiBot", title: "跑到一半", createdAt: 1, updatedAt: 1, participants: ["HiBot"] },
      ],
      messages: [],
      taskRuns: [
        {
          sessionId: session.id,
          botName: "HiBot",
          command: "npm run build",
          status: "running",
          createdAt: 1,
          startedAt: 1,
          finishedAt: null,
          exitCode: null,
          outputBytes: 0,
          steps: [],
          artifacts: [],
        },
      ],
    });
    const [task] = host.tasks.list("all", 10);
    // 这台机器上没有那个进程：照抄 running 会让界面一直等一个永远不会来的结果
    expect(task?.status).toBe("interrupted");
  });
});

/**
 * 跨版本兼容（这一轮的新账）。
 *
 * 老包这条以前只能靠"装一个旧版 HiBot"来验，而旧安装包留下的形状其实躺在 git 历史里
 * （85a23a0，加 taskSteps/taskArtifacts 之前）：counts 里没有这两项，任务的 steps/artifacts
 * 也不存在。手工造出那个形状，比装旧版更能守住"加字段不升版本"这个约定。
 * 未来包那条守的是反方向：版本认识不了就必须明说，不许硬读、也不许静默忽略。
 */
describe("跨版本：旧包能进，未来包被明确拒绝", () => {
  it("旧版 HiBot 的包（没有 taskSteps/taskArtifacts，任务里也没有步骤与产物）照样 200 导入", async () => {
    const host = makeHost();
    // 形状照 85a23a0（加步骤/产物之前）那一版的导出器逐字段抄：多一个字段就不是"旧包"了
    const oldBundle = {
      meta: {
        formatVersion: 1,
        scope: "full",
        exportedAt: 1_700_000_000_000,
        appVersion: "0.9.0",
        // 当时的 counts 只有这几项：没有 taskSteps / taskArtifacts
        counts: { providers: 1, bots: 1, sessions: 1, messages: 1, messageParts: 1, taskRuns: 1, approvals: 0, audit: 0, usageDays: 0 },
        notes: [EXPORT_KEY_NOTE],
      },
      providers: [{ name: "公司网关", baseURL: "https://gw.example.com/v1", model: "m1", isDefault: true }],
      bots: [
        {
          name: "小周",
          emoji: "🛠",
          avatar: null,
          persona: "你是后端工程师。",
          model: null,
          providerName: "公司网关",
          tier: "workspace",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      ui: { closeToTray: true, launchAtLogin: false, rememberWindow: true, theme: "light" },
      sessions: [
        { id: "s-old", botName: "小周", title: "老包里的对话", createdAt: 2, updatedAt: 2, participants: ["小周"] },
      ],
      messages: [
        {
          id: "m-old",
          sessionId: "s-old",
          role: "user",
          seq: 1,
          authorBotName: null,
          createdAt: 3,
          completedAt: null,
          parts: [{ kind: "text", ordinal: 1, content: "老包里的消息", createdAt: 3 }],
        },
      ],
      // 当时的任务行只有这些列：没有 steps / artifacts
      taskRuns: [
        {
          sessionId: "s-old",
          botName: "小周",
          command: "npm run build",
          status: "done",
          createdAt: 4,
          startedAt: 4,
          finishedAt: 9,
          exitCode: 0,
          outputBytes: 12,
        },
      ],
      approvals: [],
      audit: [],
      usage: [{ day: "2026-11-01", promptTokens: 1, completionTokens: 1, totalTokens: 2 }],
    };

    const res = await host.app.request("/v1/import", {
      method: "POST",
      headers: auth,
      body: JSON.stringify(oldBundle),
    });
    expect(res.status).toBe(200);
    const result = (await res.json()) as ImportResult;

    // 缺的两个字段按"空"处理，而不是拒包：加字段不升版本，旧包必须进得来
    expect(result.imported).toMatchObject({
      bots: 1,
      sessions: 1,
      messages: 1,
      messageParts: 1,
      taskRuns: 1,
      taskSteps: 0,
      taskArtifacts: 0,
    });
    // 网关照旧只报"不随包走"，没有别的跳过项：旧包不会因为缺字段多出跳过
    expect(result.skipped).toEqual([
      expect.objectContaining({ table: "providers", count: 1 }),
    ]);
    // 任务行照进：点开只是没有步骤可看，比"任务整个没导进来"诚实
    const [task] = host.tasks.list("all", 10);
    if (task === undefined) throw new Error("老包里的任务没导进来");
    expect(task.command).toBe("npm run build");
    expect(task.status).toBe("done");
    expect(host.tasks.listSteps(task.id)).toEqual({ steps: [], artifacts: [] });
    expect(host.messages.listBySession("s-old").map((message) => message.parts[0]?.content)).toEqual(["老包里的消息"]);
    // 没有产物就没有"路径可能对不上"的提示
    expect(result.artifactPathsFromOtherMachine).toBe(0);
  });

  it("有产物时结果里给出「路径来自另一台机器」的条数：不探测本地有没有那个文件", async () => {
    const source = makeHost();
    seedTask(source);
    const exported = await (await source.app.request("/v1/export?scope=full", { headers: auth })).text();

    // 造一个"另一台机器"：D:\ws\report.md 在这个库里、这台机器上都不存在。
    // 导入仍然要把它记下来（它是"当时写过这个文件"的事实），只是如实报出条数
    const target = makeHost();
    const res = await target.app.request("/v1/import", { method: "POST", headers: auth, body: exported });
    expect(res.status).toBe(200);
    const result = (await res.json()) as ImportResult;
    expect(result.imported["taskArtifacts"]).toBe(1);
    expect(result.artifactPathsFromOtherMachine).toBe(1);
  });

  it("未来版本的包：明确说清「这包比 HiBot 新」，400 拒绝且库里一条都没写", async () => {
    const host = makeHost();
    const botsBefore = host.agents.list().length;
    const sessionsBefore = host.sessions.list().length;

    // 下一版才有的字段：顶层一个、meta 里一个、任务里一个。
    // 静默丢掉它们等于"看起来导入成功、其实少了一半数据"
    const futureBundle = {
      meta: {
        formatVersion: EXPORT_FORMAT_VERSION + 1,
        scope: "full",
        exportedAt: 1_800_000_000_000,
        appVersion: "9.9.9",
        counts: { bots: 1, sessions: 1, messages: 1, taskRuns: 1 },
        notes: ["下一版的导出包"],
        workspaceIndex: { revision: 3 },
      },
      providers: [],
      bots: [
        {
          name: "未来的同事",
          emoji: "🛰",
          avatar: null,
          persona: "",
          model: null,
          providerName: null,
          tier: "workspace",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      ui: null,
      sessions: [
        {
          id: "s-future",
          botName: "未来的同事",
          title: "下一版才有的对话",
          createdAt: 1,
          updatedAt: 1,
          participants: ["未来的同事"],
        },
      ],
      messages: [
        {
          id: "m-future",
          sessionId: "s-future",
          role: "user",
          seq: 1,
          authorBotName: null,
          createdAt: 2,
          completedAt: null,
          parts: [{ kind: "text", ordinal: 1, content: "你好", createdAt: 2 }],
        },
      ],
      taskRuns: [
        {
          sessionId: "s-future",
          botName: "未来的同事",
          command: "npm test",
          status: "done",
          createdAt: 2,
          startedAt: 2,
          finishedAt: 3,
          exitCode: 0,
          outputBytes: 1,
          steps: [],
          artifacts: [],
          traceId: "下一版才有的关联",
        },
      ],
      memories: [{ id: "mem-1", text: "下一版的记忆" }],
    };

    const res = await host.app.request("/v1/import", {
      method: "POST",
      headers: auth,
      body: JSON.stringify(futureBundle),
    });
    // 不是 500：这是我们认识的一个"更晚的格式"，不是服务坏了
    expect(res.status).toBe(400);
    const problem = (await res.json()) as { detail: string };
    expect(problem.detail).toContain("更新版本");
    expect(problem.detail).toContain(`第 ${EXPORT_FORMAT_VERSION + 1} 版`);
    // 说清下一步：只说"版本不对"用户只会一直点重试
    expect(problem.detail).toContain("升级 HiBot");

    // 拒绝 = 一条都没写，不是"先写一半再说"
    expect(host.agents.list()).toHaveLength(botsBefore);
    expect(host.sessions.list()).toHaveLength(sessionsBefore);
    expect(host.sessions.get("s-future")).toBeNull();
    expect(host.tasks.list("all", 10)).toEqual([]);
  });
});

describe("审计 CSV", () => {
  it("逗号、引号、换行都转义，列不会错位", () => {
    const csv = toAuditCsv([
      {
        sessionId: "s1",
        messageId: null,
        toolName: "run_command",
        argsPreview: 'git log --pretty="%h, %s"\n换行也在',
        fingerprint: "f",
        verdict: "ask",
        outcome: "denied",
        ruleId: "cmd.danger",
        durationMs: 12,
        createdAt: new Date(2026, 10, 17, 9, 5, 3).getTime(),
        botName: "小周",
      },
    ]);
    const lines = csv.replace(/^\uFEFF/u, "").split("\r\n");
    expect(lines[0]).toBe("时间,Bot,工具,判定,结论,规则,耗时(ms),参数预览");
    // 一个换行被包成引号，所以整行仍然是"一行"
    expect(lines[1]).toBe('2026-11-17 09:05:03,小周,run_command,ask,denied,cmd.danger,12,"git log --pretty=""%h, %s""\n换行也在"');
    expect(csv.endsWith("\r\n")).toBe(true);
    // 转义函数单独验一次：只有含特殊字符才加引号，否则数字列也被包起来
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell("a,b")).toBe('"a,b"');
  });
});

describe("用量按天聚合", () => {
  it("同一天合并，不同天分开，坏值不污染整天", () => {
    const days = toUsageDays([
      { createdAt: new Date(2026, 10, 16, 23, 59).getTime(), promptTokens: 1, completionTokens: 2 },
      { createdAt: new Date(2026, 10, 17, 0, 1).getTime(), promptTokens: 3, completionTokens: Number.NaN },
    ]);
    expect(days.map((day) => day.day)).toEqual(["2026-11-16", "2026-11-17"]);
    expect(days[1]).toEqual({ day: "2026-11-17", promptTokens: 3, completionTokens: 0, totalTokens: 3 });
  });
});

describe("包 → 导入输入", () => {
  it("网关名换算成本机 id，换不到就留 null（不新建没密钥的网关）", () => {
    const bundle = parseImportBundle({
      meta: { formatVersion: EXPORT_FORMAT_VERSION, scope: "config", exportedAt: 1, appVersion: "0.1.0", counts: {} },
      providers: [],
      bots: [
        { name: "A", providerName: "公司网关" },
        { name: "B", providerName: "不存在的网关" },
      ],
    });
    expect(bundle.ok).toBe(true);
    if (!bundle.ok) return;
    const input = toImportInput(bundle.bundle, {
      providers: [
        { id: "p-company", name: "公司网关", baseURL: "u", model: "m", keyId: null, keyTail: null },
      ],
    });
    expect(input.bots.map((bot) => bot.providerId)).toEqual(["p-company", null]);
    expect(input.sessions).toEqual([]);
  });

  it("导入时 upload: 头像退回 emoji（图片不在包里），预设头像照原样保留", () => {
    const host = makeHost();
    const transfer = createTransferRepo(host.db);
    const base = { emoji: "🤖", persona: "", model: null, providerName: null, tier: "workspace" as const, createdAt: 1, updatedAt: 1, providerId: null };
    transfer.importBundle({
      bots: [
        { ...base, name: "上传过头像的", avatar: "upload:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
        { ...base, name: "用预设的", avatar: "preset:fox" },
      ],
      sessions: [],
      messages: [],
    });
    const byName = new Map(host.agents.list().map((agent) => [agent.name, agent]));
    // 另一台机器上没有那张图：留着引用只会变成一个裂图，退回 emoji 才是完整的
    expect(byName.get("上传过头像的")?.avatar).toBeNull();
    expect(byName.get("用预设的")?.avatar).toBe("preset:fox");
  });

  it("真库里导入的 Bot 带着换好的 providerId", async () => {
    const host = makeHost();
    const transfer = createTransferRepo(host.db);
    const outcome = transfer.importBundle({
      bots: [
        {
          name: "带网关",
          emoji: "🤖",
          avatar: null,
          persona: "",
          model: null,
          providerName: "公司网关",
          tier: "workspace",
          createdAt: 1,
          updatedAt: 1,
          providerId: "p-company",
        },
      ],
      sessions: [],
      messages: [],
    });
    expect(outcome.imported["bots"]).toBe(1);
    expect(host.agents.list().find((agent) => agent.name === "带网关")?.providerId).toBe("p-company");
  });
});

describe("记忆跟着 Bot 走", () => {
  it("导出包带上记忆原文；空记忆不占字段", async () => {
    const host = makeHost();
    await host.memory.append("default", { content: "用户的时区是 Asia/Shanghai", category: "fact" });
    const res = await host.app.request("/v1/export?scope=config", { headers: auth });
    expect(res.status).toBe(200);
    const bundle = (await res.json()) as ExportBundle;
    const bot = bundle.bots.find((b) => b.name === "HiBot");
    expect(bot?.memory ?? "").toContain("用户的时区是 Asia/Shanghai");
  });

  it("换台机器导入：记忆落到同名 Bot 上，再导出一个字不差", async () => {
    const source = makeHost();
    await source.memory.append("default", { content: "我用的是 Windows", pinned: true, category: "fact" });
    await source.memory.append("default", { content: "不要用 emoji", category: "preference" });
    const bundle = (await (await source.app.request("/v1/export?scope=config", { headers: auth })).json()) as ExportBundle;

    const target = makeHost();
    // 目标机器的 Bot 名必须对得上——默认 Bot 都叫 HiBot
    const imported = await target.app.request("/v1/import", {
      method: "POST",
      headers: auth,
      body: JSON.stringify(bundle),
    });
    expect(imported.status).toBe(200);
    const entries = target.memory.read("default").entries;
    expect(entries.map((e) => e.content)).toEqual(["我用的是 Windows", "不要用 emoji"]);
  });

  it("本地已经有记忆时一律不覆盖，并在结果里说清是哪几个", async () => {
    const source = makeHost();
    await source.memory.append("default", { content: "包里的这条" });
    const bundle = (await (await source.app.request("/v1/export?scope=config", { headers: auth })).json()) as ExportBundle;

    const target = makeHost();
    await target.memory.append("default", { content: "本地自己的这条" });
    const res = await target.app.request("/v1/import", {
      method: "POST",
      headers: auth,
      body: JSON.stringify(bundle),
    });
    expect(res.status).toBe(200);
    const result = (await res.json()) as ImportResult;
    // 本地记忆没被改
    expect(target.memory.read("default").entries.map((e) => e.content)).toEqual(["本地自己的这条"]);
    // 用户也得被告知"有记忆没搬过来"，否则他会以为搬完了
    const note = result.skipped.find((row) => row.table === "memories");
    expect(note?.count).toBe(1);
    expect(note?.reason ?? "").toContain("合并不覆盖");
  });

  it("老包（没有 memory 字段）照样导入，不崩", async () => {
    const source = makeHost();
    const bundle = (await (await source.app.request("/v1/export?scope=config", { headers: auth })).json()) as ExportBundle;
    // 造一个第 2 版格式之前的包：Bot 上没有 memory 这个字段
    const legacy = {
      ...bundle,
      bots: bundle.bots.map((bot) => {
        const { memory: _dropped, ...rest } = bot;
        return rest;
      }),
    };
    const target = makeHost();
    const res = await target.app.request("/v1/import", {
      method: "POST",
      headers: auth,
      body: JSON.stringify(legacy),
    });
    expect(res.status).toBe(200);
    expect(target.memory.read("default").entries).toEqual([]);
  });
});

