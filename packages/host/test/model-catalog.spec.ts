import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelCatalogError, MODELS_CACHE_FILE, createModelCatalog } from "../src/model-catalog.js";
import { createModelRuntime } from "../src/model-runtime.js";
import { createMemorySecretBox, createSecretStore } from "../src/secrets.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hibot-catalog-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Gateway {
  baseURL: string;
  requests: Array<{ path: string; authorization: string | undefined }>;
  close(): Promise<void>;
}

/** 真 HTTP 网关：清单接口的边界（鉴权头、状态码、超时）只有走网络才验证得到 */
async function startGateway(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<Gateway> {
  const requests: Gateway["requests"] = [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url ?? "", authorization: req.headers.authorization });
    handler(req, res);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("假网关没起来");
  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () =>
      new Promise<void>((done) => {
        // 超时用例的请求还挂在 socket 上：先断开再等 close，否则测试会卡住
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

const modelsReply =
  (models: string[], delayMs = 0) =>
  (_req: IncomingMessage, res: ServerResponse): void => {
    const send = (): void => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
    };
    if (delayMs === 0) send();
    else setTimeout(send, delayMs);
  };

function setup(
  gateway: { baseURL: string },
  catalogOptions: { ttlMs?: number; timeoutMs?: number; now?: () => number } = {},
) {
  const dir = tempDir();
  const secrets = createSecretStore({ dataDir: dir, box: createMemorySecretBox() });
  const runtime = createModelRuntime({ dataDir: dir, secrets });
  const provider = runtime.createProvider({
    name: "测试网关",
    baseURL: gateway.baseURL,
    model: "m-default",
    apiKey: "sk-catalog-secret-1234",
  });
  const catalog = createModelCatalog({
    dataDir: dir,
    secrets,
    ...(catalogOptions.ttlMs === undefined ? {} : { ttlMs: catalogOptions.ttlMs }),
    ...(catalogOptions.timeoutMs === undefined ? {} : { timeoutMs: catalogOptions.timeoutMs }),
    ...(catalogOptions.now === undefined ? {} : { now: catalogOptions.now }),
  });
  return { dir, secrets, runtime, catalog, providerId: provider.id };
}

describe("模型清单缓存", () => {
  it("首次拉取访问网关，TTL 内第二次命中缓存只请求一次", async () => {
    const gateway = await startGateway(modelsReply(["m-b", "m-a", "m-b", "  "]));
    try {
      const { catalog, providerId } = setup(gateway);
      const first = await catalog.listModels(providerId);
      expect(first.models).toEqual(["m-b", "m-a"]);
      expect(first.fromCache).toBe(false);
      expect(gateway.requests).toHaveLength(1);
      expect(gateway.requests[0]?.authorization).toBe("Bearer sk-catalog-secret-1234");

      const second = await catalog.listModels(providerId);
      expect(second).toMatchObject({ models: ["m-b", "m-a"], fromCache: true });
      expect(second.fetchedAt).toBe(first.fetchedAt);
      expect(gateway.requests).toHaveLength(1);
    } finally {
      await gateway.close();
    }
  });

  it("refresh=true 绕过缓存强制重拉", async () => {
    const gateway = await startGateway(modelsReply(["m-a"]));
    try {
      const { catalog, providerId } = setup(gateway);
      await catalog.listModels(providerId);
      const refreshed = await catalog.listModels(providerId, { refresh: true });
      expect(refreshed.fromCache).toBe(false);
      expect(gateway.requests).toHaveLength(2);
    } finally {
      await gateway.close();
    }
  });

  it("超过 TTL 后重新请求网关", async () => {
    const gateway = await startGateway(modelsReply(["m-a"]));
    try {
      let clock = 1_000;
      const { catalog, providerId } = setup(gateway, { ttlMs: 1000, now: () => clock });
      await catalog.listModels(providerId);
      clock = 1_500;
      expect((await catalog.listModels(providerId)).fromCache).toBe(true);
      clock = 2_001;
      expect((await catalog.listModels(providerId)).fromCache).toBe(false);
      expect(gateway.requests).toHaveLength(2);
    } finally {
      await gateway.close();
    }
  });

  it("坏 JSON 当空缓存：不崩，照常拉取并重建缓存", async () => {
    const gateway = await startGateway(modelsReply(["m-a"]));
    try {
      const { catalog, providerId, dir } = setup(gateway);
      writeFileSync(join(dir, MODELS_CACHE_FILE), "{ 这不是 JSON", "utf8");
      expect((await catalog.listModels(providerId)).models).toEqual(["m-a"]);
      expect((await catalog.listModels(providerId)).fromCache).toBe(true);
      expect(gateway.requests).toHaveLength(1);
    } finally {
      await gateway.close();
    }
  });

  /*
   * 这条守的是「清单是辅助、不是命门」：网关抖一下（5xx/超时/限流）不该让用户
   * 连一个正在用的模型名都选不到。但过时清单必须带着 stale 交出去——
   * 而用户点「刷新」时不许拿旧清单冒充新结果，那是这类提示最容易撒的谎。
   */
  it("TTL 过期后网关挂了：退回旧清单并标 stale；refresh 仍如实报错；失败不写缓存", async () => {
    let failing = false;
    const gateway = await startGateway((req, res) => {
      if (failing) {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end("bad gateway");
        return;
      }
      modelsReply(["m-a", "m-b"])(req, res);
    });
    try {
      let clock = 1_000;
      const { catalog, providerId } = setup(gateway, { ttlMs: 1000, now: () => clock });
      const first = await catalog.listModels(providerId);
      expect(first).toMatchObject({ models: ["m-a", "m-b"], fromCache: false, stale: false });

      failing = true;
      clock = 5_000;
      const staleList = await catalog.listModels(providerId);
      expect(staleList).toMatchObject({ models: ["m-a", "m-b"], fromCache: true, stale: true });
      // 旧清单的 fetchedAt 必须还是原来那一次，不能被"现在"覆盖
      expect(staleList.fetchedAt).toBe(first.fetchedAt);
      expect(staleList.staleReason).toContain("502");

      const error = await catalog.listModels(providerId, { refresh: true }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ModelCatalogError);
      expect((error as ModelCatalogError).code).toBe("upstream");

      failing = false;
      const back = await catalog.listModels(providerId, { refresh: true });
      expect(back).toMatchObject({ models: ["m-a", "m-b"], fromCache: false, stale: false });
      expect(back.fetchedAt).toBe(clock);
    } finally {
      await gateway.close();
    }
  });

  it("网关一直不回包时按超时失败，错误是 upstream 且文案可读", async () => {
    const gateway = await startGateway(() => {
      /* 故意不响应 */
    });
    try {
      const { catalog, providerId } = setup(gateway, { timeoutMs: 80 });
      const error = await catalog.listModels(providerId).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ModelCatalogError);
      expect((error as ModelCatalogError).code).toBe("upstream");
      expect((error as ModelCatalogError).message).toContain("没有响应");
    } finally {
      await gateway.close();
    }
  });

  it("同一网关的并发请求只打一次上游", async () => {
    const gateway = await startGateway(modelsReply(["m-a", "m-b"], 80));
    try {
      const { catalog, providerId } = setup(gateway);
      const [a, b] = await Promise.all([catalog.listModels(providerId), catalog.listModels(providerId)]);
      expect(gateway.requests).toHaveLength(1);
      expect(a.models).toEqual(["m-a", "m-b"]);
      expect(b.models).toEqual(["m-a", "m-b"]);
      expect(a.fromCache).toBe(false);
      expect(b.fromCache).toBe(false);
    } finally {
      await gateway.close();
    }
  });

  it("换密钥或改地址后缓存自动失效", async () => {
    const gateway = await startGateway(modelsReply(["m-a"]));
    try {
      const { catalog, providerId, runtime } = setup(gateway);
      await catalog.listModels(providerId);
      expect(gateway.requests).toHaveLength(1);

      // 换密钥：keyId 变了，旧缓存不能再命中
      const updated = runtime.updateProvider(providerId, {
        name: "测试网关",
        baseURL: gateway.baseURL,
        model: "m-default",
        apiKey: "sk-catalog-secret-5678",
      });
      expect(updated.ok).toBe(true);
      await catalog.listModels(providerId);
      expect(gateway.requests).toHaveLength(2);
      expect(gateway.requests[1]?.authorization).toBe("Bearer sk-catalog-secret-5678");

      // 改地址：baseURL 是缓存键的一部分
      const moved = runtime.updateProvider(providerId, {
        name: "测试网关",
        baseURL: `${gateway.baseURL}/alt`,
        model: "m-default",
      });
      expect(moved.ok).toBe(true);
      await catalog.listModels(providerId);
      expect(gateway.requests).toHaveLength(3);
      expect(gateway.requests[2]?.path).toBe("/v1/alt/models");
    } finally {
      await gateway.close();
    }
  });

  it("未知网关与未配密钥分别报 not_found / no_key", async () => {
    const gateway = await startGateway(modelsReply(["m-a"]));
    try {
      const { catalog, runtime } = setup(gateway);
      const missing = await catalog.listModels("不存在").catch((e: unknown) => e);
      expect(missing).toBeInstanceOf(ModelCatalogError);
      expect((missing as ModelCatalogError).code).toBe("not_found");

      const noKey = runtime.createProvider({ name: "没密钥", baseURL: gateway.baseURL, model: "m-a" });
      const error = await catalog.listModels(noKey.id).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ModelCatalogError);
      expect((error as ModelCatalogError).code).toBe("no_key");
      expect(gateway.requests).toHaveLength(0);
    } finally {
      await gateway.close();
    }
  });

  it("上游 500 与形状错误都报 upstream，不把密钥带进错误文案", async () => {
    const gateway = await startGateway((_req, res) => {
      // 故意把请求头回显在错误体里：有的网关真会这么干
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "bad key sk-catalog-secret-1234" }));
    });
    try {
      const { catalog, providerId } = setup(gateway);
      const error = (await catalog.listModels(providerId).catch((e: unknown) => e)) as ModelCatalogError;
      expect(error.code).toBe("upstream");
      expect(error.message).toContain("HTTP 500");
      expect(error.message).not.toContain("sk-catalog-secret-1234");
    } finally {
      await gateway.close();
    }
  });

  it("缓存文件里只有一个网关的最新条目，且没有临时文件残留", async () => {
    const gateway = await startGateway(modelsReply(["m-a"]));
    try {
      const { catalog, providerId, dir } = setup(gateway);
      await catalog.listModels(providerId);
      await catalog.listModels(providerId, { refresh: true });
      const files = readdirSync(dir).filter((f) => f.includes("models-cache"));
      expect(files).toEqual([MODELS_CACHE_FILE]);
    } finally {
      await gateway.close();
    }
  });
});

describe("embeddings 能力探测", () => {
  it("2xx 为 true、4xx 为 false、5xx 为 unknown，缓存命中不重探", async () => {
    let status = 200;
    const gateway = await startGateway((req, res) => {
      if (req.url?.endsWith("/embeddings")) {
        res.writeHead(status);
        res.end("{}");
        return;
      }
      modelsReply(["m-a"])(req, res);
    });
    try {
      const { catalog, providerId } = setup(gateway);
      const first = await catalog.probeCapabilities(providerId, { refresh: true });
      expect(first.embeddings).toBe(true);
      const requests = gateway.requests.length;
      expect((await catalog.probeCapabilities(providerId)).embeddings).toBe(true);
      expect(gateway.requests).toHaveLength(requests);
      status = 404;
      expect((await catalog.probeCapabilities(providerId, { refresh: true })).embeddings).toBe(false);
      status = 500;
      expect((await catalog.probeCapabilities(providerId, { refresh: true })).embeddings).toBe("unknown");
    } finally {
      await gateway.close();
    }
  });
});
