import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);

if (args.includes("--help")) {
  console.log("Usage: node scripts/probe-embedding.mjs [--env-file=PATH] [--out=PATH]");
  console.log("Reads HIBOT_REAL_BASE_URL, HIBOT_REAL_API_KEY and HIBOT_REAL_MODEL from the environment or env file.");
  console.log("Writes a credential-free JSON report to .tmp/embedding-probe.json by default.");
  process.exit(0);
}

function option(name) {
  const prefix = `--${name}=`;
  return args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function parseEnv(source) {
  const values = {};
  for (const line of source.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (match) values[match[1]] = match[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return values;
}

const envFile = option("env-file");
const fileEnv = envFile ? parseEnv(await readFile(resolve(root, envFile), "utf8")) : {};
const baseURL = process.env.HIBOT_REAL_BASE_URL ?? fileEnv.HIBOT_REAL_BASE_URL;
const apiKey = process.env.HIBOT_REAL_API_KEY ?? fileEnv.HIBOT_REAL_API_KEY;
const model = process.env.HIBOT_REAL_MODEL ?? fileEnv.HIBOT_REAL_MODEL;
const result = {
  startedAt: new Date().toISOString(),
  status: "blocked",
  reason: "missing credentials",
  missing: [
    ...(!baseURL ? ["HIBOT_REAL_BASE_URL"] : []),
    ...(!apiKey ? ["HIBOT_REAL_API_KEY"] : []),
    ...(!model ? ["HIBOT_REAL_MODEL"] : []),
  ],
};

if (result.missing.length === 0) {
  const started = performance.now();
  try {
    const response = await fetch(`${baseURL.replace(/\/+$/, "")}/embeddings`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model, input: "hibot embedding probe" }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json().catch(() => null);
    const vector = body?.data?.[0]?.embedding;
    result.status = response.ok ? "supported" : response.status >= 400 && response.status < 500 ? "unsupported" : "unknown";
    result.httpStatus = response.status;
    result.latencyMs = Math.round(performance.now() - started);
    result.dimensions = Array.isArray(vector) ? vector.length : null;
    if (!response.ok) result.reason = "embedding request failed";
  } catch (error) {
    result.status = "unknown";
    result.reason = error?.name === "TimeoutError" ? "request timed out" : "network or response error";
    result.latencyMs = Math.round(performance.now() - started);
  }
}

result.finishedAt = new Date().toISOString();
const output = resolve(root, option("out") ?? ".tmp/embedding-probe.json");
await mkdir(dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(result, null, 2)}\n`, "utf8");
console.log(JSON.stringify(result));
