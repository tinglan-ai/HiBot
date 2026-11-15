import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createModelCatalog } from "../src/model-catalog.js";
import { createModelRuntime } from "../src/model-runtime.js";
import { createMemorySecretBox, createSecretStore } from "../src/secrets.js";
import { auth, makeHost } from "./helpers.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Gateway {
  baseURL: string;
  requests: Array<{ path: string; authorization: string | undefined }>;
  close(): Promise<void>;
}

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
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "hibot-catalog-api-"));
  dirs.push(dataDir);
  // 运行时的密钥库必须与清单共用：清单要能解开网关配置里的 keyId
  const secrets = createSecretStore({ dataDir, box: createMemorySecretBox() });
  const runtime = createModelRuntime({ dataDir, secrets });
  const catalog = createModelCatalog({ dataDir, secrets });
  const host = makeHost({ provider: null, modelRuntime: runtime, modelCatalog: catalog, dataDir });
  return { ...host, dataDir, runtime };
}

describe("模型清单接口", () => {
  it("GET /v1/settings/providers/:id/models：返回清单与 fetchedAt，缓存命中只请求一次，refresh 强制重拉", async () => {
    const gateway = await startGateway((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "m-a" }, { id: "m-b" }] }));
    });
    try {
      const host = setup();
      const created = await host.app.request("/v1/settings/providers", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          name: "A 网关",
          baseURL: gateway.baseURL,
          model: "m-a",
          apiKey: "sk-route-secret-9999",
        }),
      });
      const providerId = ((await created.json()) as { provider: { id: string } }).provider.id;

      const first = await host.app.request(`/v1/settings/providers/${providerId}/models`, { headers: auth });
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as { models: string[]; fetchedAt: number; fromCache: boolean };
      expect(firstBody.models).toEqual(["m-a", "m-b"]);
      expect(typeof firstBody.fetchedAt).toBe("number");
      expect(firstBody.fromCache).toBe(false);
      expect(gateway.requests).toHaveLength(1);
      expect(gateway.requests[0]?.authorization).toBe("Bearer sk-route-secret-9999");

      const cached = (await (
        await host.app.request(`/v1/settings/providers/${providerId}/models`, { headers: auth })
      ).json()) as { fromCache: boolean; fetchedAt: number };
      expect(cached.fromCache).toBe(true);
      expect(cached.fetchedAt).toBe(firstBody.fetchedAt);
      expect(gateway.requests).toHaveLength(1);

      const refreshed = await host.app.request(
        `/v1/settings/providers/${providerId}/models?refresh=1`,
        { headers: auth },
      );
      expect(refreshed.status).toBe(200);
      expect(((await refreshed.json()) as { fromCache: boolean }).fromCache).toBe(false);
      expect(gateway.requests).toHaveLength(2);
      // 响应里没有密钥
      expect(JSON.stringify(firstBody)).not.toContain("sk-route-secret-9999");
      host.db.close();
    } finally {
      await gateway.close();
    }
  });

  it("未知网关 404，未配密钥 409", async () => {
    const gateway = await startGateway((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
    });
    try {
      const host = setup();
      const missing = await host.app.request("/v1/settings/providers/不存在/models", { headers: auth });
      expect(missing.status).toBe(404);
      expect(((await missing.json()) as { code: string }).code).toBe("NOT_FOUND");

      const created = await host.app.request("/v1/settings/providers", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ name: "没密钥", baseURL: gateway.baseURL, model: "m-a" }),
      });
      const providerId = ((await created.json()) as { provider: { id: string } }).provider.id;
      const noKey = await host.app.request(`/v1/settings/providers/${providerId}/models`, { headers: auth });
      expect(noKey.status).toBe(409);
      expect(((await noKey.json()) as { code: string }).code).toBe("MODEL_NOT_CONFIGURED");
      expect(gateway.requests).toHaveLength(0);
      host.db.close();
    } finally {
      await gateway.close();
    }
  });

  it("上游失败 502，detail 脱敏且不含密钥", async () => {
    const gateway = await startGateway((_req, res) => {
      // 有的网关会把请求头或 key 回显在错误页里
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "upstream exploded for sk-route-secret-9999" }));
    });
    try {
      const host = setup();
      const created = await host.app.request("/v1/settings/providers", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ name: "坏网关", baseURL: gateway.baseURL, model: "m-a", apiKey: "sk-route-secret-9999" }),
      });
      const providerId = ((await created.json()) as { provider: { id: string } }).provider.id;

      const res = await host.app.request(`/v1/settings/providers/${providerId}/models`, { headers: auth });
      expect(res.status).toBe(502);
      const text = await res.text();
      expect(text).not.toContain("sk-route-secret-9999");
      const body = JSON.parse(text) as { code: string; detail: string; status: number };
      expect(body.code).toBe("MODEL_GATEWAY_FAILED");
      expect(body.status).toBe(502);
      expect(body.detail).toContain("HTTP 500");
      host.db.close();
    } finally {
      await gateway.close();
    }
  });
});
