import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createModelCatalog } from "../src/model-catalog.js";
import { createModelRuntime } from "../src/model-runtime.js";
import { createMemorySecretBox, createSecretStore } from "../src/secrets.js";

/**
 * 三项能力探测的真网关验收。
 *
 * 为什么单独一条：`capability.spec.ts` 与 `model-catalog.spec.ts` 里那十几条
 * 全跑在假网关的响应上——它们证明的是"给定这种回包，判断对不对"。
 * 从上线到现在，`fetchCapabilities` 从没在**真网关**上跑过：真网关的三种回包会不会
 * 落在分类函数留的缝里（比如流式其实悄悄降级成整块 JSON、思考字段只在流式里出现），
 * 只有真跑一次才知道。这条用例把"探一次"的成本控制在三次极小请求（实测合计
 * 约 320 prompt token / 46 completion token）。
 *
 * 默认 skip：CI 与日常 pnpm test 里它一条都不跑，只有同时给了三个环境变量才真跑
 * （HIBOT_REAL_BASE_URL / HIBOT_REAL_API_KEY / HIBOT_REAL_MODEL，见
 * docs-internal/.local/real-gateway.env）。跟 live-eval.spec.ts 同一套开关。
 *
 * 断言的是"测得出确定结论"，不是"结论必须是 true"：换一个不支持工具的模型来跑，
 * tools 判成 false 也是正确行为。所以这里钉的是更硬的两条——① 三项都不是 unknown
 * （unknown 意味着我们没测出来，那正是这条用例要防的）；② 第二次调用命中 24h 缓存、
 * 一次新请求都不发（探测在花钱，缓存失效等于每次打开设置都在偷偷扣钱）。
 */

const BASE_URL = (process.env.HIBOT_REAL_BASE_URL ?? "").trim();
const API_KEY = (process.env.HIBOT_REAL_API_KEY ?? "").trim();
const MODEL = (process.env.HIBOT_REAL_MODEL ?? "").trim();

/** 三件套齐了才真跑：少一个就整组跳过，而不是跑一半再报错 */
const LIVE = BASE_URL !== "" && API_KEY !== "" && MODEL !== "";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!LIVE)("真网关：三项能力探测", () => {
  it("tools / stream / reasoning 三项都测得出确定结论，且 24 小时缓存生效", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "hibot-real-probe-"));
    dirs.push(dataDir);
    // 密钥库与清单必须共用一份：清单要能解开网关配置里的 keyId
    const secrets = createSecretStore({ dataDir, box: createMemorySecretBox() });
    const runtime = createModelRuntime({ dataDir, secrets });
    const provider = runtime.createProvider({
      name: "真网关",
      baseURL: BASE_URL,
      model: MODEL,
      apiKey: API_KEY,
    });

    /*
     * 数请求次数：一次探测固定三次（tools / stream / reasoning），
     * 第二次读缓存必须 0 次。包 fetch 而不是数日志，是因为"有没有出网"
     * 正是缓存这件事的全部内容。
     */
    let requests = 0;
    const counted: typeof fetch = async (input, init) => {
      requests += 1;
      return fetch(input, init);
    };
    const catalog = createModelCatalog({ dataDir, secrets, fetchImpl: counted });

    const first = await catalog.probeCapabilities(provider.id);
    console.log(`[real-probe] ${MODEL} → tools=${String(first.tools)} stream=${String(first.stream)} reasoning=${String(first.reasoning)}`);
    console.log(`[real-probe] 原因：${first.reason ?? "(无)"} | ${first.streamReason ?? "(无)"} | ${first.reasoningReason ?? "(无)"}`);
    console.log(`[real-probe] 出网 ${requests} 次`);

    expect(requests).toBe(3);
    // unknown = 没测出来。限流/鉴权/超时都会落到这里，那说明结论不该被当成验收通过
    expect(first.tools).not.toBe("unknown");
    expect(first.stream).not.toBe("unknown");
    expect(first.reasoning).not.toBe("unknown");
    expect(typeof first.probedAt).toBe("number");

    const second = await catalog.probeCapabilities(provider.id);
    expect(requests).toBe(3);
    // 缓存命中回的是同一条结论（probedAt 相同），不是重新测了一次
    expect(second.probedAt).toBe(first.probedAt);
    expect(second.tools).toBe(first.tools);

    // refresh 强制重测：三项再来一遍
    await catalog.probeCapabilities(provider.id, { refresh: true });
    expect(requests).toBe(6);
  }, 120_000);
});
