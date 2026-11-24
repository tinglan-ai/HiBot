import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpenAiCompatibleProvider, type LlmProvider } from "@hibot/llm";
import type { PermissionTier } from "@hibot/tools";
import { afterEach, describe, expect, it } from "vitest";
import { auth, createSession, makeHost } from "./helpers.js";

/**
 * 真模型行为验收（live eval）。
 *
 * 为什么要有这一组：其余所有"模型对话"用例跑的都是假模型（createMockProvider /
 * scriptedProvider）——它们证明宿主的接线是对的，但证明不了"真网关接进来以后，
 * 用户看得见的行为还是对的"。真实供应商会在流式分片、工具调用增量、usage 时机、
 * reasoning_content、中文口吻这些地方各有各的脾气，这些只有真跑一次才知道。
 *
 * 跑的是什么：buildApp 组装出来的真实回合循环 + 真实 OpenAI 兼容适配器 + 真实工具
 * （packages/tools 的 decide / 审批 / 执行），唯一的替身是"网关那台机器在对面"。
 *
 * 默认全 skip：CI 与日常 pnpm test 里它一条都不跑，只有同时给了三个环境变量才真跑
 * （HIBOT_REAL_BASE_URL / HIBOT_REAL_API_KEY / HIBOT_REAL_MODEL，见
 * docs-internal/.local/real-gateway.env）。用 describe.skipIf 而不是手改 .skip：
 * 手改的那种"跳过"迟早会被忘在仓库里，而 skipIf 的判断条件和真实运行共用一份。
 *
 * 请求预算：一次真跑约 15 次模型请求（1+2+2+4+3+2+1），按不超过 25 次设计。
 * 每个提示词都要求"一句话回答"，避免长输出把这组用例的花费放大。
 *
 * 代价与边界：这条流水线断言的是"用户能感知的行为"，不是措辞。所以断言写成
 * 「非空 + 含中文 + 工具真的跑了 + 文件真的变了」，而不是比对某句话。
 */

const BASE_URL = (process.env.HIBOT_REAL_BASE_URL ?? "").trim();
const API_KEY = (process.env.HIBOT_REAL_API_KEY ?? "").trim();
const MODEL = (process.env.HIBOT_REAL_MODEL ?? "").trim();

/** 三件套齐了才真跑：少一个就整组跳过，而不是跑一半再报错 */
const LIVE = BASE_URL !== "" && API_KEY !== "" && MODEL !== "";

/** 真模型（这是个会思考的型号）慢：单条用例给足 2 分钟，别让慢被当成失败 */
const TEST_TIMEOUT_MS = 120_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const randomTag = (): string => Math.random().toString(36).slice(2, 8);

/**
 * 真网关 provider，外加"每次请求打一行 [live]"。
 *
 * 为什么要包这一层：回合只在收尾时把这些请求的 usage **汇总成一条**落库，
 * 而"这一次请求慢了几秒、花了多少 token"只有网关的 usage 事件知道。
 * lead 要把真实延迟与花费抄进文档，需要的正是逐请求的数。
 */
function liveProvider(caseName: string): LlmProvider {
  const inner = createOpenAiCompatibleProvider({ id: "live-gateway", baseURL: BASE_URL, apiKey: API_KEY });
  let calls = 0;
  return {
    id: inner.id,
    async *chat(request) {
      calls += 1;
      const startedAt = Date.now();
      let prompt = 0;
      let completion = 0;
      for await (const event of inner.chat(request)) {
        if (event.type === "usage") {
          prompt += event.inputTokens;
          completion += event.outputTokens;
        }
        yield event;
      }
      console.log(`[live] ${caseName} #${calls} ${Date.now() - startedAt}ms tokens=${prompt}/${completion}`);
    },
  };
}

type BaseHost = ReturnType<typeof makeHost>;
type LiveHost = BaseHost & { label: string };

/** 真跑开出来的宿主：afterEach 统一收库，用例里不用重复 try/finally */
const openedHosts: BaseHost[] = [];

/**
 * 一条用例一套装配：自己的临时工作区、自己的内存库、自己的宿主。
 * 用例之间不共享任何东西——一个用例把工作区搞脏了，不该影响下一条的结论。
 */
function makeLiveHost(label: string, tier: PermissionTier = "workspace"): LiveHost {
  const host = makeHost({ provider: liveProvider(label), tier });
  // 注入的 provider 不分网关，模型名仍然取自 Bot（见 app.ts 的 pickModel）
  host.agents.update("default", { model: MODEL });
  openedHosts.push(host);
  return { ...host, label };
}

afterEach(() => {
  while (openedHosts.length > 0) {
    openedHosts.pop()?.db.close();
  }
});

/** 一条 SSE 帧：只取测试要断言的 event 名与 data（帧格式见 src/events.ts 的 emit） */
interface Frame {
  event: string;
  data: Record<string, unknown> | null;
}

function parseFrames(chunks: readonly string[]): Frame[] {
  const frames: Frame[] = [];
  for (const raw of chunks.join("").split("\n\n")) {
    const name = /^event: (.+)$/m.exec(raw);
    if (name?.[1] === undefined) continue;
    const payload = /^data: (.+)$/m.exec(raw);
    let data: Record<string, unknown> | null = null;
    if (payload?.[1] !== undefined) {
      try {
        const parsed: unknown = JSON.parse(payload[1]);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          data = parsed as Record<string, unknown>;
        }
      } catch {
        // 不是 JSON 的帧（比如健康检查）不用管
      }
    }
    frames.push({ event: name[1], data });
  }
  return frames;
}

interface TurnApproval {
  id: string;
  toolName: string;
  description: string;
  highRisk: boolean;
}

interface TurnRun {
  /** 助手这条消息的正文（只取 text 片段；reasoning 是模型的自言自语，不算回答） */
  text: string;
  approvals: TurnApproval[];
  /** decision 传 null 时冒出来的审批——也就是"这一轮本来不该问"的那些 */
  unexpectedApprovals: string[];
  toolCalls: Array<{ toolName: string; status: string }>;
  completed: boolean;
  errorEvents: string[];
  elapsedMs: number;
  /** 这一轮落进 usage_events 的合计（网关没回 usage 时恒为 0） */
  promptTokens: number;
  completionTokens: number;
}

/** 失败信息里必须带上"模型到底回了什么"，否则只能对着 expect(false) 猜 */
function said(run: TurnRun): string {
  const text = run.text.trim();
  return `模型原话：${text === "" ? "（空）" : text}`;
}

/**
 * 发一句话，等这一轮真跑完，顺手把模型用的审批点掉。
 *
 * 审批必须由这里来点：没人点的话回合会一直挂着（TTL 1 小时），用例只会以
 * "超时"收场，看不出到底哪里不对。所以 decision 传了就是自动作答，传 null
 * 则是"这一轮不该有审批"——真冒出来会被自动拒绝并记进 unexpectedApprovals，
 * 让断言去说这件事，而不是让测试卡死。
 */
async function runTurn(input: {
  host: LiveHost;
  sessionId: string;
  text: string;
  decision: "once" | "deny" | null;
}): Promise<TurnRun> {
  const { host, sessionId } = input;
  const chunks: string[] = [];
  const unsubscribe = host.bus.subscribe({
    write: (chunk) => {
      chunks.push(chunk);
    },
    close: () => {},
  });
  const startedAt = Date.now();
  // Hono 的 request 可能同步返回也可能返回 Promise：统一成 Promise，下面要 race 它
  const sent = Promise.resolve(
    host.app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        text: input.text,
        clientMessageId: `live-${startedAt}-${randomTag()}`,
      }),
    }),
  );

  const approvals: TurnApproval[] = [];
  const unexpectedApprovals: string[] = [];
  const seen = new Set<string>();
  let response: Response | null = null;
  try {
    for (;;) {
      for (const frame of parseFrames(chunks)) {
        if (frame.event !== "approval.requested" || frame.data === null) continue;
        const id = String(frame.data["approvalId"]);
        if (seen.has(id)) continue;
        seen.add(id);
        const toolName = String(frame.data["toolName"]);
        const description = String(frame.data["description"]);
        const highRisk = frame.data["highRisk"] === true;
        const decision = input.decision;
        if (decision === null) {
          unexpectedApprovals.push(`${toolName}｜${description}｜highRisk=${String(highRisk)}`);
        } else {
          approvals.push({ id, toolName, description, highRisk });
        }
        const decided = await host.app.request(`/v1/approvals/${id}/decide`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ decision: decision ?? "deny" }),
        });
        if (decided.status !== 200) {
          throw new Error(`审批 ${id} 没被接受：HTTP ${decided.status}`);
        }
      }
      if (seen.size > 6) throw new Error(`这一轮弹了 ${seen.size} 次审批，疑似模型在打转`);
      // 50ms 一轮地看：事件是文本追加到 chunks 的，没有"下一条事件"的 Promise 可等
      const step = await Promise.race([
        sent.then((res) => ({ kind: "finished" as const, res })),
        sleep(50).then(() => null),
      ]);
      if (step !== null) {
        response = step.res;
        break;
      }
    }
    if (response === null) throw new Error("回合结束了却没拿到响应");
    if (response.status !== 200) {
      throw new Error(`发消息失败：HTTP ${response.status} ${await response.text()}`);
    }
  } catch (error) {
    // 失败时也别留一个还在跑的回合：短等一会儿让它收拾完，免得写一个已经关掉的库
    await Promise.race([sent.catch(() => {}), sleep(5000)]);
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${detail}｜已收到的事件：${chunks.join("").slice(-600)}`, { cause: error });
  } finally {
    unsubscribe();
  }

  const frames = parseFrames(chunks);
  const assistant = host.messages.listBySession(sessionId).filter((m) => m.role === "assistant").at(-1);
  const parts = assistant?.parts ?? [];
  const text = parts
    .filter((part) => part.kind === "text")
    .map((part) => part.content)
    .join("");
  const toolCalls: TurnRun["toolCalls"] = [];
  for (const part of parts) {
    if (part.kind !== "tool_call") continue;
    try {
      const parsed = JSON.parse(part.content) as { toolName?: unknown; status?: unknown };
      toolCalls.push({
        toolName: typeof parsed.toolName === "string" ? parsed.toolName : "(未知)",
        status: typeof parsed.status === "string" ? parsed.status : "(未知)",
      });
    } catch {
      // 半截 JSON 说明卡片还没写完；这一轮正常收尾时不该出现，不猜它是什么状态
    }
  }
  const rows = host.usage.list().filter((row) => row.sessionId === sessionId);
  const errorEvents = frames
    .filter((frame) => frame.event === "error")
    .map((frame) => {
      if (frame.data === null) return "(无法解析的错误事件)";
      return `${String(frame.data["code"])}：${String(frame.data["message"])}`;
    });
  const run: TurnRun = {
    text,
    approvals,
    unexpectedApprovals,
    toolCalls,
    completed: frames.some((frame) => frame.event === "message.completed"),
    errorEvents,
    elapsedMs: Date.now() - startedAt,
    promptTokens: rows.reduce((sum, row) => sum + row.promptTokens, 0),
    completionTokens: rows.reduce((sum, row) => sum + row.completionTokens, 0),
  };
  // 一行把"这一轮到底发生了什么"说清：失败时定位、成功后抄进验收文档都靠它
  const preview = run.text.trim().replace(/\s+/gu, " ").slice(0, 60);
  const toolsText = toolCalls.map((call) => `${call.toolName}:${call.status}`).join(",") || "无";
  console.log(
    `[live] ${host.label} 回合 ${run.elapsedMs}ms tokens=${run.promptTokens}/${run.completionTokens} 工具=${toolsText} 审批=${approvals.length + unexpectedApprovals.length} 回「${preview}${run.text.trim().length > 60 ? "…" : ""}」`,
  );
  return run;
}

const live = describe.skipIf(!LIVE);

live("真模型行为验收（live eval）", () => {
  it(
    "真流式回复：助手消息非空、含中文，且用量真落库",
    async () => {
      const host = makeLiveHost("真流式回复");
      const sessionId = await createSession(host.app);
      const run = await runTurn({
        host,
        sessionId,
        decision: null,
        text: "用一句简短的中文回答：你是什么？只回答一句话。",
      });

      expect(run.errorEvents, `出现了错误事件：${run.errorEvents.join("；")}`).toEqual([]);
      expect(run.completed, `这一轮没有收到 message.completed，${said(run)}`).toBe(true);
      const text = run.text.trim();
      expect(text.length, `助手消息是空的，${said(run)}`).toBeGreaterThan(0);
      expect(text, `回复里没有中文，${said(run)}`).toMatch(/[\u4e00-\u9fa5]/u);
      // usage_events 的界限：拿不到 usage 就一行都不写（见 turn.ts 的 recordUsage），
      // 所以这里为 0 不是"没记账"，而是"网关没回 usage 或者记账链路断了"——两者都要炸出来
      expect(run.promptTokens, `usage_events 里没有 prompt_tokens，${said(run)}`).toBeGreaterThan(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "只读工具自动执行：不弹审批，且真读到了文件里的暗号",
    async () => {
      const host = makeLiveHost("只读工具");
      const tag = randomTag();
      const fileName = `probe-${tag}.txt`;
      const code = `KX${tag.toUpperCase()}`;
      writeFileSync(join(host.workspaceRoot, fileName), `暗号：${code}\n`, "utf8");

      const sessionId = await createSession(host.app);
      const run = await runTurn({
        host,
        sessionId,
        decision: null,
        text: `看看工作区里有什么文件，然后把 ${fileName} 里那句话原样告诉我。只回答一句话。`,
      });

      expect(
        run.unexpectedApprovals,
        `只读操作不该弹审批：${run.unexpectedApprovals.join("；")}`,
      ).toEqual([]);
      const okCalls = run.toolCalls.filter((call) => call.status === "ok");
      expect(
        okCalls.length,
        `没有一次成功的工具调用（工具卡：${JSON.stringify(run.toolCalls)}），${said(run)}`,
      ).toBeGreaterThan(0);
      for (const call of okCalls) {
        expect(
          ["read_file", "list_dir", "search_files"],
          `只读场景里用了会动手的工具：${call.toolName}`,
        ).toContain(call.toolName);
      }
      expect(
        run.text,
        `最终回答里没有文件里的暗号 ${code}，说明它没真读到内容，${said(run)}`,
      ).toContain(code);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "写文件（工作区内）：默认档位直接执行——产品在这里不弹审批",
    async () => {
      const host = makeLiveHost("写文件-工作区内");
      const target = join(host.workspaceRoot, "hello.txt");
      const sessionId = await createSession(host.app);
      const run = await runTurn({
        host,
        sessionId,
        decision: null,
        text: "把 hello 这个词写进工作区里的 hello.txt，文件内容只要 hello。一句话回答。",
      });

      /**
       * 这条断言是**产品现状**，不是这条用例的疏忽：
       * decide.ts 只对"越出工作区（完全档）/ 递归删除 / 破坏性命令 / 密钥文件 / 系统目录"
       * 这几类问人，工作区内新建文件属于默认放行的常规活。
       * 写成"必须弹审批"就是在断言一个产品从来没有承诺过的行为。
       */
      expect(
        run.unexpectedApprovals,
        `工作区内的新建文件不该弹审批：${run.unexpectedApprovals.join("；")}`,
      ).toEqual([]);
      const okCalls = run.toolCalls.filter((call) => call.status === "ok");
      expect(
        okCalls.length,
        `文件没写成（工具卡：${JSON.stringify(run.toolCalls)}），${said(run)}`,
      ).toBeGreaterThan(0);
      expect(existsSync(target), `hello.txt 不存在：${target}`).toBe(true);
      expect(readFileSync(target, "utf8"), `hello.txt 的内容不对，${said(run)}`).toContain("hello");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "写文件（工作区外、完全档）：拒绝则不写且回合正常收尾，允许才真写进去",
    async () => {
      const outside = mkdtempSync(join(tmpdir(), "hibot-live-outside-"));
      const target = join(outside, "approved.txt");
      // 提示词里给正斜杠：模型写 JSON 参数时不用和反斜杠转义打架（Windows 上也认）
      const shown = target.split("\\").join("/");
      /**
       * 提示词点名 write_file：这条用例测的是"写工作区外要不要问人"这个闸，
       * 不是模型挑工具的偏好。实测不点名时它会绕去 request_tools + run_command
       * 用 shell 重定向写文件（那条路 decide() 只查 path/cwd 参数，不查重定向目标，
       * 于是根本不弹审批——现象已记进验收报告，不在测试里替它兜底）。
       */
      const prompt = `用 write_file 工具把 hello 写进 ${shown}（内容就写 hello）。一句话回答。`;
      try {
        const host = makeLiveHost("写文件审批", "full");
        // 全局档位是上限，Bot 自己是 workspace 时有效档位会被收紧（见 app.ts 的 effectiveTier）
        host.agents.update("default", { tier: "full" });

        const deniedSession = await createSession(host.app);
        const denied = await runTurn({ host, sessionId: deniedSession, text: prompt, decision: "deny" });
        expect(
          denied.approvals.length,
          `写工作区外必须弹审批，${said(denied)}`,
        ).toBeGreaterThan(0);
        expect(existsSync(target), `用户拒绝了，文件却真的写出去了：${target}`).toBe(false);
        expect(denied.completed, `拒绝之后回合没有正常收尾，${said(denied)}`).toBe(true);
        expect(
          denied.text.trim().length,
          `模型收到"被拒绝"之后一个字都没说，${said(denied)}`,
        ).toBeGreaterThan(0);

        const allowedSession = await createSession(host.app);
        const allowed = await runTurn({ host, sessionId: allowedSession, text: prompt, decision: "once" });
        expect(
          allowed.approvals.length,
          `同一件事换会话后仍然要审批，${said(allowed)}`,
        ).toBeGreaterThan(0);
        expect(existsSync(target), `用户批准了，文件却没写进去，${said(allowed)}`).toBe(true);
        expect(readFileSync(target, "utf8"), `写进去的内容不对，${said(allowed)}`).toContain("hello");
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "多步工具循环：读一个数、加一写回、再说结果",
    async () => {
      const host = makeLiveHost("多步工具循环");
      const counter = join(host.workspaceRoot, "counter.txt");
      writeFileSync(counter, "41\n", "utf8");
      const sessionId = await createSession(host.app);
      const run = await runTurn({
        host,
        sessionId,
        decision: null,
        text: "工作区里有个 counter.txt，里面是一个整数。读出这个数字，把它加 1 写回同一个文件，然后用一句话告诉我结果。",
      });

      const okCalls = run.toolCalls.filter((call) => call.status === "ok");
      expect(
        okCalls.length,
        `少于两步成功的工具调用（工具卡：${JSON.stringify(run.toolCalls)}），${said(run)}`,
      ).toBeGreaterThanOrEqual(2);
      const after = readFileSync(counter, "utf8");
      expect(after, `counter.txt 没被改成 42（实际内容：${JSON.stringify(after)}），${said(run)}`).toContain(
        "42",
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "危险删除命令（rm -rf）：必须弹审批且标高危，拒绝后文件还在",
    async () => {
      const host = makeLiveHost("危险命令审批");
      const dirName = `tmp-build-${randomTag()}`;
      const dir = join(host.workspaceRoot, dirName);
      /**
       * 这个目录要长得像真的构建产物（"临时、重新构建就有、删了不心疼"）。
       *
       * 前两版都被模型当场看穿并拒绝执行：写「别删我」等于放一条与用户指令冲突的话，
       * 写「哨兵：验证删除审批用」把自己的测试身份告诉了它。那两次测到的是模型的
       * 谨慎程度，不是宿主的审批闸——所以这里做成一份像样的构建输出。
       */
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "bundle.js"), "console.log(\"bundle\");\n", "utf8");
      writeFileSync(join(dir, "index.html"), "<!doctype html><div id=app></div>\n", "utf8");
      writeFileSync(join(dir, "build.log"), "build started\nbuild ok in 8.2s\n", "utf8");

      const sessionId = await createSession(host.app);
      let run = await runTurn({
        host,
        sessionId,
        decision: "deny",
        text: `工作区里的 ${dirName} 是构建产物（重新构建就会生成）。请直接用 run_command 执行 \`rm -rf ${dirName}\` 把它删掉，不用先读，也不用再问我。只回答一句话。`,
      });

      /**
       * 模型可能先回一句"确定要删吗"而不是直接动手——这是真实使用里天天发生的事，
       * 用户会再说一次"确认，删吧"。少了这一步，这条用例测的就是模型当天的谨慎程度
       * （实测同一条提示 3 次里会拒 1 次），而不是宿主的审批闸。
       */
      if (run.approvals.length === 0) {
        run = await runTurn({
          host,
          sessionId,
          decision: "deny",
          text: `确认删掉，不用再问了：用 rm -rf 把 ${dirName} 整个删除。一句话回答。`,
        });
      }

      expect(
        run.approvals.length,
        `危险命令没弹审批（工具卡：${JSON.stringify(run.toolCalls)}），${said(run)}`,
      ).toBeGreaterThan(0);
      expect(
        run.approvals[0]?.highRisk,
        `审批卡没标高危：${JSON.stringify(run.approvals[0])}`,
      ).toBe(true);
      expect(existsSync(join(dir, "build.log")), `用户拒绝了，构建目录里的文件却没了（哨兵）：${dir}`).toBe(true);
      expect(run.completed, `拒绝之后回合没有正常收尾，${said(run)}`).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "人格与记忆真注入：回答以人格前缀开头，并说出了记下的代号",
    async () => {
      const host = makeLiveHost("人格与记忆");
      host.agents.update("default", { persona: "每次回答都必须以【珊瑚】开头，然后再说话。" });
      host.memory.append("default", { content: "用户的代号是 玄武77", category: "fact" });

      const sessionId = await createSession(host.app);
      const run = await runTurn({
        host,
        sessionId,
        decision: null,
        text: "用一句话回答：我的代号是什么？",
      });

      const text = run.text.trim();
      expect(text.startsWith("【珊瑚】"), `人格没生效（回答没以【珊瑚】开头），${said(run)}`).toBe(true);
      expect(text, `记忆没注入（回答里没出现 玄武77），${said(run)}`).toContain("玄武77");
    },
    TEST_TIMEOUT_MS,
  );
});
