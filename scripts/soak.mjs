#!/usr/bin/env node
// 72h local run: node scripts/soak.mjs --duration-ms=259200000 --interval-ms=10000 --json --out=soak-report.json
// Requires an idle machine. Gate checks should use the short smoke command.
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = join(import.meta.dirname, "..");
const hostModule = await import(pathToFileURL(join(root, "packages/host/dist/index.mjs")));
const llmModule = await import(pathToFileURL(join(root, "packages/llm/dist/index.mjs")));

function argsOf(argv) {
  return Object.fromEntries(argv.map((arg) => {
    const [key, ...value] = arg.replace(/^--/u, "").split("=");
    return [key, value.join("=") || "true"];
  }));
}

const args = argsOf(process.argv.slice(2));
const durationMs = Number(args["duration-ms"] ?? 20_000);
const cycles = Number(args.cycles ?? Math.max(1, Math.ceil(durationMs / Number(args["interval-ms"] ?? 1000))));
const intervalMs = Number(args["interval-ms"] ?? 1000);
const out = args.out;
if (![durationMs, cycles, intervalMs].every(Number.isFinite) || durationMs < 1 || cycles < 1 || intervalMs < 1) {
  throw new Error("duration-ms、cycles、interval-ms 必须为正数");
}

const dataDir = await mkdtemp(join(tmpdir(), "hibot-soak-"));
const rssStart = process.memoryUsage().rss;
let rssMax = rssStart;
let eventCount = 0;
let errors = 0;
let messages = 0;
let sessions = 0;
let completedCycles = 0;
const startedAt = new Date().toISOString();
let host;
try {
  await mkdir(join(dataDir, "workspace"), { recursive: true });
  host = await hostModule.startHost({ dataDir, workspaceRoot: join(dataDir, "workspace"), provider: llmModule.createMockProvider() });
  const response = await fetch(`${host.origin}/v1/sessions`, {
    headers: { authorization: `Bearer ${host.token}` },
  });
  if (!response.ok) throw new Error(`读取会话失败：HTTP ${response.status}`);
  const eventController = new AbortController();
  const eventTask = fetch(`${host.origin}/v1/events`, {
    headers: { authorization: `Bearer ${host.token}` }, signal: eventController.signal,
  }).then(async (eventResponse) => {
    if (!eventResponse.ok || eventResponse.body === null) throw new Error(`SSE 连接失败：HTTP ${eventResponse.status}`);
    const reader = eventResponse.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const frames = pending.split("\n\n");
      pending = frames.pop() ?? "";
      eventCount += frames.filter((frame) => frame.split("\n").some((line) => line.startsWith("id:") )).length;
    }
  }).catch((error) => { if (!eventController.signal.aborted) throw error; });

  const deadline = Date.now() + durationMs;
  for (let index = 0; index < cycles && Date.now() < deadline; index += 1) {
    const headers = { authorization: `Bearer ${host.token}`, "content-type": "application/json" };
    try {
      const created = await fetch(`${host.origin}/v1/sessions`, {
        method: "POST", headers, body: JSON.stringify({ agentId: "default" }),
      });
      if (!created.ok) throw new Error(`创建会话失败：HTTP ${created.status}`);
      const body = await created.json();
      sessions += 1;
      const message = await fetch(`${host.origin}/v1/sessions/${body.session.id}/messages`, {
        method: "POST", headers, body: JSON.stringify({ text: `soak ${index}`, clientMessageId: `soak-${index}` }),
      });
      if (!message.ok) throw new Error(`发送消息失败：HTTP ${message.status}`);
      messages += 1;
    } catch {
      errors += 1;
    }
    completedCycles += 1;
    rssMax = Math.max(rssMax, process.memoryUsage().rss);
    if (index + 1 < cycles && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  eventController.abort();
  await eventTask;
} finally {
  if (host) await host.close();
}

const dbBytes = await stat(join(dataDir, "hibot.db")).then((info) => info.size).catch(() => 0);
const rssEnd = process.memoryUsage().rss;
const attempted = messages + errors;
const report = {
  startedAt, durationMs: Date.now() - Date.parse(startedAt), cycles: completedCycles, sessions, messages,
  rssKb: { start: Math.round(rssStart / 1024), max: Math.round(rssMax / 1024), end: Math.round(rssEnd / 1024) },
  eventCount, dbBytes, errors, errorRate: attempted === 0 ? 0 : errors / attempted,
};
const text = args.json === "true" ? JSON.stringify(report, null, 2) : `HiBot soak\n${JSON.stringify(report, null, 2)}`;
console.log(text);
if (out) await writeFile(out, `${text}\n`, "utf8");
await rm(dataDir, { recursive: true, force: true });
if (report.errorRate > Number(args["max-error-rate"] ?? 0.01) || (rssEnd - rssStart) / 1024 > Number(args["max-rss-growth-kb"] ?? 256_000)) {
  console.error("soak 超出错误率或 RSS 增长阈值");
  process.exitCode = 1;
}
