import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readModelConfig, writeModelConfig } from "../src/config.js";
import { createModelRuntime } from "../src/model-runtime.js";
import { createMemorySecretBox, createSecretStore, type SecretBox } from "../src/secrets.js";
import { auth, createSession, makeHost } from "./helpers.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hibot-config-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("模型配置", () => {
  it("没配过时读出来是空的，不抛", () => {
    const config = readModelConfig(tempDir());
    expect(config).toEqual({ baseURL: "", model: "", keyId: null, keyTail: null });
  });

  it("写进去能读回来", () => {
    const dir = tempDir();
    writeModelConfig(dir, { baseURL: "https://gw.example.com/v1", model: "deepseek-v4-pro", keyId: "k1", keyTail: "ab12" });
    expect(readModelConfig(dir)).toEqual({
      baseURL: "https://gw.example.com/v1",
      model: "deepseek-v4-pro",
      keyId: "k1",
      keyTail: "ab12",
    });
  });

  it("配置文件坏了就当没配过，不让宿主起不来", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "config.json"), "{ 这不是 JSON", "utf8");
    expect(readModelConfig(dir)).toEqual({ baseURL: "", model: "", keyId: null, keyTail: null });
  });
});

describe("密钥库", () => {
  /** 假盒：加密就是把字符串反转，足够验证"落盘的不是明文" */
  const flipBox: SecretBox = {
    kind: "safeStorage",
    encrypt: (plain) => [...plain].toReversed().join(""),
    decrypt: (payload) => [...payload].toReversed().join(""),
  };

  it("磁盘上存的不是明文", () => {
    const dir = tempDir();
    const store = createSecretStore({ dataDir: dir, box: flipBox });
    const { keyId } = store.put("sk-super-secret-key");

    const files = readdirSync(join(dir, "secrets"));
    expect(files).toEqual([`${keyId}.bin`]);
    // 文件名不含 provider 名，内容也不是明文（《05》§3）
    expect(readFileSync(join(dir, "secrets", files[0]!), "utf8")).not.toContain("sk-super-secret-key");
    expect(store.get(keyId)).toBe("sk-super-secret-key");
  });

  it("解不开时返回 null 而不是抛（换了机器/用户账户）", () => {
    const dir = tempDir();
    const store = createSecretStore({ dataDir: dir, box: flipBox });
    const { keyId } = store.put("sk-abc");
    writeFileSync(join(dir, "secrets", `${keyId}.bin`), "被别的东西覆盖了", "utf8");

    const otherStore = createSecretStore({ dataDir: dir, box: { ...flipBox, decrypt: () => { throw new Error("DPAPI 解不开"); } } });
    expect(otherStore.get(keyId)).toBeNull();
  });

  it("内存盒不落盘，且重启后读不回来", () => {
    const dir = tempDir();
    const box = createMemorySecretBox();
    const store = createSecretStore({ dataDir: dir, box });
    const { keyId, tail } = store.put("sk-mem-1234");
    expect(tail).toBe("1234");
    expect(store.get(keyId)).toBe("sk-mem-1234");
    expect(readdirSync(dir)).not.toContain("secrets");

    const afterRestart = createSecretStore({ dataDir: dir, box });
    expect(afterRestart.get(keyId)).toBeNull();
  });

  it("删掉后读不到", () => {
    const dir = tempDir();
    const store = createSecretStore({ dataDir: dir, box: flipBox });
    const { keyId } = store.put("sk-x");
    store.remove(keyId);
    expect(store.get(keyId)).toBeNull();
  });
});

/** 每个用例一个独立目录 + 内存盒，互不串味 */
function runtime(dir: string, fetchImpl?: typeof fetch) {
  const secrets = createSecretStore({ dataDir: dir, box: createMemorySecretBox() });
  return createModelRuntime({ dataDir: dir, secrets, ...(fetchImpl ? { fetchImpl } : {}) });
}

describe("模型运行时", () => {
  it("保存后能解析出 provider，界面只能看到尾号", () => {
    const dir = tempDir();
    const rt = runtime(dir);
    const settings = rt.save({ baseURL: "https://gw.example.com/v1/", model: " deepseek-v4-pro ", apiKey: "sk-abcdefgh1234" });

    expect(settings).toEqual({
      configured: true,
      baseURL: "https://gw.example.com/v1",
      model: "deepseek-v4-pro",
      keyTail: "1234",
    });
    // 整个返回对象序列化出来也不该有明文
    expect(JSON.stringify(settings)).not.toContain("sk-abcdefgh1234");
    expect(rt.resolve()?.model).toBe("deepseek-v4-pro");
  });

  it("只改地址不传 apiKey 时保留原密钥", () => {
    const dir = tempDir();
    const rt = runtime(dir);
    rt.save({ baseURL: "https://a.example.com/v1", model: "m1", apiKey: "sk-keep9999" });
    const next = rt.save({ baseURL: "https://b.example.com/v1", model: "m2" });
    expect(next.keyTail).toBe("9999");
    expect(next.baseURL).toBe("https://b.example.com/v1");
    expect(rt.resolve()?.model).toBe("m2");
  });

  it("配置不全时 resolve 返回 null", () => {
    const dir = tempDir();
    const rt = runtime(dir);
    rt.save({ baseURL: "https://a.example.com/v1", model: "m1" }); // 没有密钥
    expect(rt.resolve()).toBeNull();
    expect(rt.settings().configured).toBe(false);
  });

  it("测试连接：成功时报出可见模型数", async () => {
    const dir = tempDir();
    const calls: Array<{ url: string; auth: string }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), auth: String(new Headers(init?.headers).get("authorization")) });
      return new Response(JSON.stringify({ data: [{ id: "a" }, { id: "b" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const rt = runtime(dir, fakeFetch);
    rt.save({ baseURL: "https://gw.example.com/v1", model: "m", apiKey: "sk-xyz" });
    const result = await rt.testConnection();

    expect(result.ok).toBe(true);
    expect(result.message).toContain("2 个模型");
    // 探的是 /models 而不是 chat：不花 token
    expect(calls[0]?.url).toBe("https://gw.example.com/v1/models");
    expect(calls[0]?.auth).toBe("Bearer sk-xyz");
  });

  it("测试连接：密钥不对时说人话，且不回显密钥", async () => {
    const dir = tempDir();
    const fakeFetch = (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch;
    const rt = runtime(dir, fakeFetch);
    rt.save({ baseURL: "https://gw.example.com/v1", model: "m", apiKey: "sk-bad-9999" });

    const result = await rt.testConnection();
    expect(result.ok).toBe(false);
    expect(result.message).toContain("密钥不对");
    expect(result.message).not.toContain("sk-bad-9999");
  });

  it("测试连接：连不上也不抛，只返回失败", async () => {
    const dir = tempDir();
    const fakeFetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const rt = runtime(dir, fakeFetch);
    rt.save({ baseURL: "https://gw.example.com/v1", model: "m", apiKey: "sk-x" });

    const result = await rt.testConnection();
    expect(result.ok).toBe(false);
    expect(result.message).toContain("ECONNREFUSED");
  });
});

describe("设置接口（HTTP）", () => {
  it("没配模型时读到的就是未配置，且不含任何密钥字段", async () => {
    const { app, db } = makeHost();
    const res = await app.request("/v1/settings/model", { headers: auth });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    // injected 是"宿主装配方式"（这里注入了 mock provider），与密钥无关，故单独列出
    expect(body).toEqual({ configured: false, baseURL: "", model: "", keyTail: null, injected: true });
    db.close();
  });

  it("保存后立刻生效，响应里只有尾号", async () => {
    const { app, db } = makeHost();
    const saved = await app.request("/v1/settings/model", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ baseURL: "https://gw.example.com/v1", model: "glm-5.3", apiKey: "sk-secret-5678" }),
    });
    expect(saved.status).toBe(200);
    const text = await saved.text();
    expect(text).toContain("5678");
    expect(text).not.toContain("sk-secret-5678");

    const again = await app.request("/v1/settings/model", { headers: auth });
    expect((await again.json()) as Record<string, unknown>).toMatchObject({ configured: true, model: "glm-5.3" });
    db.close();
  });

  it("地址不是 http(s) 时拒绝，不写盘", async () => {
    const { app, db, model } = makeHost();
    const res = await app.request("/v1/settings/model", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ baseURL: "file:///etc/passwd", model: "m" }),
    });
    expect(res.status).toBe(400);
    expect(model.settings().configured).toBe(false);
    db.close();
  });

  it("没配模型时发消息返回 MODEL_NOT_CONFIGURED，而不是假装能聊", async () => {
    // 这里故意不注入 provider：走"用户配置"这条真实路径
    const { app, db } = makeHost({ provider: null });
    const sessionId = await createSession(app);
    const res = await app.request(`/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ text: "你好", clientMessageId: "nc-1" }),
    });
    expect(res.status).toBe(409);
    const problem = (await res.json()) as { code: string; detail: string };
    expect(problem.code).toBe("MODEL_NOT_CONFIGURED");
    expect(problem.detail).toContain("设置");
    db.close();
  });
});
