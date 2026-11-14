import { startHost } from "./index.js";

/**
 * 独立运行宿主，不启动 Electron。
 *
 * 用途有两个：
 * 1. 开发时后端单跑（`node --experimental-strip-types packages/host/src/cli.ts`）
 * 2. 验证 ADR-0002 的约束：renderer 只依赖 HTTP/SSE，宿主不需要窗口
 */
const port = process.env.HIBOT_PORT ? Number(process.env.HIBOT_PORT) : 8799;
const host = await startHost({ port });

console.log(`HiBot host listening on ${host.origin}`);
console.log(`token: ${host.token}`);
console.log("");
console.log("试一下：");
console.log(`  curl -s ${host.origin}/v1/health`);
console.log(`  curl -N -H "Authorization: Bearer ${host.token}" ${host.origin}/v1/events`);

async function shutdown(): Promise<void> {
  await host.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
