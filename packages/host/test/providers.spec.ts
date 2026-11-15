import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readProvidersConfig } from "../src/config.js";
import { createModelRuntime } from "../src/model-runtime.js";
import { createSecretStore, type SecretBox } from "../src/secrets.js";
import { auth, makeHost } from "./helpers.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hibot-providers-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * 假盒：加密就是把字符串反转。
 *
 * 这里必须用**文件盒**（kind 不是 memory）：要验证"删网关会把密钥文件也删掉"，
 * 内存盒根本不落盘，那条断言就成了空转。
 */
const flipBox: SecretBox = {
  kind: "safeStorage",
  encrypt: (plain) => [...plain].toReversed().join(""),
  decrypt: (payload) => [...payload].toReversed().join(""),
};

function runtime(dir: string, fetchImpl?: typeof fetch) {
  const secrets = createSecretStore({ dataDir: dir, box: flipBox });
  return createModelRuntime({ dataDir: dir, secrets, ...(fetchImpl ? { fetchImpl } : {}) });
}

const secretFile = (dir: string, keyId: string): string => join(dir, "secrets", `${keyId}.bin`);

const emptyView = { providers: [], defaultProviderId: null };

describe("多网关配置", () => {
  it("老 config.json 读出来是一条默认网关，旧值一个不丢，且不立刻回写", () => {
    const dir = tempDir();
    const legacy = {
      model: { baseURL: "https://old.example.com/v1", model: "deepseek-v4-pro", keyId: "k-old", keyTail: "4321" },
    };
    writeFileSync(join(dir, "config.json"), JSON.stringify(legacy), "utf8");

    expect(readProvidersConfig(dir)).toEqual({
      providers: [
        {
          id: "default",
          name: "默认网关",
          baseURL: "https://old.example.com/v1",
          model: "deepseek-v4-pro",
          keyId: "k-old",
          keyTail: "4321",
        },
      ],
      defaultProviderId: "default",
    });

    const rt = runtime(dir);
    const view = rt.providers();
    expect(view.defaultProviderId).toBe("default");
    expect(view.providers).toHaveLength(1);
    expect(view.providers[0]).toMatchObject({
      id: "default",
      name: "默认网关",
      baseURL: "https://old.example.com/v1",
      model: "deepseek-v4-pro",
      keyTail: "4321",
      isDefault: true,
    });
    // 那个 keyId 是手工编的，磁盘上没有对应密文，所以算未配置——但旧字段一个都没丢
    expect(view.providers[0]?.configured).toBe(false);
    expect(rt.settings()).toEqual({
      configured: false,
      baseURL: "https://old.example.com/v1",
      model: "deepseek-v4-pro",
      keyTail: "4321",
    });
    // 只读不写：老文件原样躺着，回滚到旧安装包仍然读得懂
    expect(JSON.parse(readFileSync(join(dir, "config.json"), "utf8"))).toEqual(legacy);
  });

  it("新建的网关出现在列表里，第一个自动成为默认，列表里没有任何密钥字段", () => {
    const dir = tempDir();
    const rt = runtime(dir);
    const first = rt.createProvider({
      name: "公司网关",
      baseURL: "https://a.example.com/v1/",
      model: "m-a",
      apiKey: "sk-company-1111",
    });
    const second = rt.createProvider({
      name: "个人网关",
      baseURL: "https://b.example.com/v1",
      model: "m-b",
      apiKey: "sk-personal-2222",
    });

    // 尾斜杠要去掉：否则拼出来是 https://.../v1//models
    expect(first.baseURL).toBe("https://a.example.com/v1");
    expect(first.keyTail).toBe("1111");
    expect(first.isDefault).toBe(true);
    expect(second.isDefault).toBe(false);

    const view = rt.providers();
    expect(view.defaultProviderId).toBe(first.id);
    expect(view.providers.map((p) => p.id)).toEqual([first.id, second.id]);
    expect(view.providers.map((p) => p.isDefault)).toEqual([true, false]);
    expect(view.providers.map((p) => p.configured)).toEqual([true, true]);

    // 明文密钥一步都不出宿主进程；连 keyId（密文文件名）都不在视图里
    const text = JSON.stringify(view);
    expect(text).not.toContain("sk-company-1111");
    expect(text).not.toContain("sk-personal-2222");
    for (const provider of view.providers) expect(provider).not.toHaveProperty("keyId");
  });

  it("改地址不动密钥：keyId 不变、旧密钥文件还在、只回尾号", () => {
    const dir = tempDir();
    const rt = runtime(dir);
    const created = rt.createProvider({
      name: "公司网关",
      baseURL: "https://a.example.com/v1",
      model: "m-a",
      apiKey: "sk-secret-1234",
    });
    const keyId = readProvidersConfig(dir).providers[0]?.keyId ?? "";
    expect(existsSync(secretFile(dir, keyId))).toBe(true);

    const updated = rt.updateProvider(created.id, {
      name: "公司网关",
      baseURL: "https://c.example.com/v1",
      model: "m-c",
    });
    if (!updated.ok) throw new Error(`更新失败：${updated.message}`);
    expect(updated.provider).toMatchObject({
      id: created.id,
      baseURL: "https://c.example.com/v1",
      model: "m-c",
      keyTail: "1234",
      isDefault: true,
    });
    expect(JSON.stringify(updated)).not.toContain("sk-secret-1234");

    // 没传 apiKey = 不动密钥：配置里的 keyId 与磁盘上的密文都得原样
    expect(readProvidersConfig(dir).providers[0]?.keyId).toBe(keyId);
    expect(existsSync(secretFile(dir, keyId))).toBe(true);
    expect(rt.resolve()?.model).toBe("m-c");
  });

  it("换密钥时新密文先落盘、旧密文文件被删，配置指向新的那个", () => {
    const dir = tempDir();
    const rt = runtime(dir);
    const created = rt.createProvider({
      name: "公司网关",
      baseURL: "https://a.example.com/v1",
      model: "m-a",
      apiKey: "sk-old-8888",
    });
    const oldKeyId = readProvidersConfig(dir).providers[0]?.keyId ?? "";
    expect(existsSync(secretFile(dir, oldKeyId))).toBe(true);

    const updated = rt.updateProvider(created.id, {
      name: "公司网关",
      baseURL: "https://a.example.com/v1",
      model: "m-a",
      apiKey: "sk-new-9999",
    });
    if (!updated.ok) throw new Error(`更新失败：${updated.message}`);
    expect(updated.provider.keyTail).toBe("9999");

    const newKeyId = readProvidersConfig(dir).providers[0]?.keyId ?? "";
    expect(newKeyId).not.toBe(oldKeyId);
    expect(existsSync(secretFile(dir, oldKeyId))).toBe(false);
    expect(existsSync(secretFile(dir, newKeyId))).toBe(true);
  });

  it("写配置失败时换 Key 不丢旧密钥，新密文也不留孤儿", () => {
    const dir = tempDir();
    const rt = runtime(dir);
    const created = rt.createProvider({
      name: "公司网关",
      baseURL: "https://a.example.com/v1",
      model: "m-a",
      apiKey: "sk-old-8888",
    });
    const oldKeyId = readProvidersConfig(dir).providers[0]?.keyId ?? "";
    expect(existsSync(secretFile(dir, oldKeyId))).toBe(true);

    // 让 writeProvidersConfig 的第一步就失败：tmp 路径被一个目录占着
    mkdirSync(join(dir, "config.json.tmp"));

    expect(() =>
      rt.updateProvider(created.id, {
        name: "公司网关",
        baseURL: "https://a.example.com/v1",
        model: "m-a",
        apiKey: "sk-new-9999",
      }),
    ).toThrow();

    // 旧配置仍然完整指向旧密钥，旧密钥文件必须还在
    expect(readProvidersConfig(dir).providers[0]?.keyId).toBe(oldKeyId);
    expect(existsSync(secretFile(dir, oldKeyId))).toBe(true);
    // 新密文已经清理：secrets 目录里只剩原来那一份
    expect(readdirSync(join(dir, "secrets"))).toHaveLength(1);
    expect(rt.resolve()?.model).toBe("m-a");
  });

  it("删网关时写配置失败不能先删密钥", () => {
    const dir = tempDir();
    const rt = runtime(dir);
    const keep = rt.createProvider({
      name: "默认网关",
      baseURL: "https://a.example.com/v1",
      model: "m-default",
      apiKey: "sk-keep-0001",
    });
    const drop = rt.createProvider({
      name: "临时网关",
      baseURL: "https://b.example.com/v1",
      model: "m-drop",
      apiKey: "sk-drop-0002",
    });
    const dropKeyId = readProvidersConfig(dir).providers.find((p) => p.id === drop.id)?.keyId ?? "";
    expect(existsSync(secretFile(dir, dropKeyId))).toBe(true);

    mkdirSync(join(dir, "config.json.tmp"));
    expect(() => rt.removeProvider(drop.id)).toThrow();

    // 配置没写成，网关和密钥都得原样还在
    expect(readProvidersConfig(dir).providers.map((p) => p.id)).toEqual([keep.id, drop.id]);
    expect(existsSync(secretFile(dir, dropKeyId))).toBe(true);
  });

  it("删默认网关返回 conflict；找不到的 id 返回 not_found", () => {
    const dir = tempDir();
    const rt = runtime(dir);
    const first = rt.createProvider({
      name: "默认网关",
      baseURL: "https://a.example.com/v1",
      model: "m-a",
      apiKey: "sk-a-1111",
    });
    rt.createProvider({ name: "备用", baseURL: "https://b.example.com/v1", model: "m-b", apiKey: "sk-b-2222" });

    expect(rt.removeProvider(first.id)).toMatchObject({ ok: false, code: "conflict" });
    expect(rt.removeProvider("不存在")).toMatchObject({ ok: false, code: "not_found" });
    expect(rt.providers().providers).toHaveLength(2);
    expect(rt.updateProvider("不存在", { name: "x", baseURL: "https://x.example.com/v1", model: "m" })).toMatchObject({
      ok: false,
      code: "not_found",
    });
  });

  it("只剩一条网关（默认指针被清空）时也不许删，否则设置页会空白", () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        providers: [
          { id: "only", name: "唯一", baseURL: "https://only.example.com/v1", model: "m", keyId: null, keyTail: null },
        ],
        defaultProviderId: null,
      }),
      "utf8",
    );

    expect(runtime(dir).removeProvider("only")).toMatchObject({ ok: false, code: "conflict" });
  });

  it("删普通网关会删掉它自己的密钥文件，默认网关的密钥不受影响", () => {
    const dir = tempDir();
    const rt = runtime(dir);
    const keep = rt.createProvider({
      name: "默认网关",
      baseURL: "https://a.example.com/v1",
      model: "m-default",
      apiKey: "sk-keep-0001",
    });
    const drop = rt.createProvider({
      name: "临时网关",
      baseURL: "https://b.example.com/v1",
      model: "m-drop",
      apiKey: "sk-drop-0002",
    });
    const dropKeyId = readProvidersConfig(dir).providers.find((p) => p.id === drop.id)?.keyId ?? "";
    expect(existsSync(secretFile(dir, dropKeyId))).toBe(true);

    expect(rt.removeProvider(drop.id)).toEqual({ ok: true });
    expect(existsSync(secretFile(dir, dropKeyId))).toBe(false);
    expect(rt.providers().providers.map((p) => p.id)).toEqual([keep.id]);
    // 默认网关照旧能用：删别人不该影响自己
    expect(rt.resolve()?.model).toBe("m-default");
    expect(rt.settings().configured).toBe(true);
  });

  it("设默认网关后列表标记与 resolve() 都跟着换到新网关", async () => {
    const dir = tempDir();
    const calls: string[] = [];
    const fakeFetch = ((url: string | URL | Request) => {
      calls.push(String(url));
      return Promise.resolve(
        new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } }),
      );
    }) as unknown as typeof fetch;
    const rt = runtime(dir, fakeFetch);
    const first = rt.createProvider({
      name: "A",
      baseURL: "https://a.example.com/v1",
      model: "m-a",
      apiKey: "sk-a-1111",
    });
    const second = rt.createProvider({
      name: "B",
      baseURL: "https://b.example.com/v1",
      model: "m-b",
      apiKey: "sk-b-2222",
    });

    // 已经是默认的再设一次：幂等，不当错误
    expect(rt.setDefaultProvider(first.id)).toEqual({ ok: true });
    expect(rt.setDefaultProvider(second.id)).toEqual({ ok: true });

    const view = rt.providers();
    expect(view.defaultProviderId).toBe(second.id);
    expect(view.providers.find((p) => p.id === second.id)?.isDefault).toBe(true);
    expect(view.providers.find((p) => p.id === first.id)?.isDefault).toBe(false);

    // 不传 agent = 默认网关：模型与探测地址都必须是 B 的
    expect(rt.resolve()?.model).toBe("m-b");
    await rt.testProvider(null);
    expect(calls).toEqual(["https://b.example.com/v1/models"]);

    expect(rt.setDefaultProvider("不存在")).toMatchObject({ ok: false, code: "not_found" });
    expect(rt.providers().defaultProviderId).toBe(second.id);
  });

  it("resolve：Bot 用自己的网关与模型；网关不存在时退回默认；只覆盖模型不改网关", () => {
    const dir = tempDir();
    const rt = runtime(dir);
    rt.createProvider({ name: "默认", baseURL: "https://a.example.com/v1", model: "m-default", apiKey: "sk-a-1111" });
    const other = rt.createProvider({
      name: "另一个",
      baseURL: "https://b.example.com/v1",
      model: "m-other",
      apiKey: "sk-b-2222",
    });

    expect(rt.resolve({ providerId: other.id })?.model).toBe("m-other");
    expect(rt.resolve({ providerId: other.id, model: "m-bot" })?.model).toBe("m-bot");
    // 指向一条已经不存在的网关：退回默认，而不是 null——Bot 不该因为别人删了网关直接不能聊
    expect(rt.resolve({ providerId: "已经被删掉的网关" })?.model).toBe("m-default");
    // null 与"没传"都是默认网关
    expect(rt.resolve({ providerId: null })?.model).toBe("m-default");
    expect(rt.resolve()?.model).toBe("m-default");
    // 只覆盖模型时网关没变：用 provider 实例身份验证，而不是只看模型名
    expect(rt.resolve({ model: "m-bot" })?.provider).toBe(rt.resolve()?.provider);
    expect(rt.resolve({ providerId: other.id })?.provider).not.toBe(rt.resolve()?.provider);
  });

  it("网关缺密钥时 resolve 返回 null，不拿半个配置去发请求", () => {
    const dir = tempDir();
    const rt = runtime(dir);
    const created = rt.createProvider({ name: "没填密钥", baseURL: "https://a.example.com/v1", model: "m-a" });

    expect(created.configured).toBe(false);
    expect(rt.resolve({ providerId: created.id })).toBeNull();
    expect(rt.settings().configured).toBe(false);
  });

  it("testProvider 探的是指定网关自己的 /models，不会串到默认网关", async () => {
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
    rt.createProvider({ name: "默认", baseURL: "https://a.example.com/v1", model: "m-a", apiKey: "sk-a-1111" });
    const other = rt.createProvider({
      name: "另一个",
      baseURL: "https://b.example.com/v1",
      model: "m-b",
      apiKey: "sk-b-2222",
    });

    const result = await rt.testProvider(other.id);
    expect(result.ok).toBe(true);
    expect(result.message).toContain("2 个模型");
    // HIB-124：真的发了请求就要有耗时，界面靠它区分"慢"和"不通"
    expect(typeof result.latencyMs).toBe("number");
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    // 地址、密钥都必须是"另一个"这条的
    expect(calls).toEqual([{ url: "https://b.example.com/v1/models", auth: "Bearer sk-b-2222" }]);

    expect(await rt.testProvider("不存在")).toEqual({ ok: false, message: "找不到这个网关" });
    // null = 默认网关
    expect((await rt.testProvider(null)).ok).toBe(true);
    expect(calls[1]?.url).toBe("https://a.example.com/v1/models");
  });

  it("坏 JSON / 字段类型不对时返回空配置，不崩", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "config.json"), "{ 这不是 JSON", "utf8");
    expect(runtime(dir).providers()).toEqual(emptyView);
    expect(runtime(dir).settings()).toEqual({ configured: false, baseURL: "", model: "", keyTail: null });

    writeFileSync(join(dir, "config.json"), JSON.stringify({ providers: "不是数组" }), "utf8");
    expect(runtime(dir).providers()).toEqual(emptyView);

    writeFileSync(join(dir, "config.json"), JSON.stringify({ providers: [{ id: 42 }] }), "utf8");
    expect(runtime(dir).providers()).toEqual(emptyView);
  });
});

describe("网关设置接口", () => {
  it("新增/改/设默认/删的接线：响应里没有明文密钥，删默认网关被拒", async () => {
    const dir = tempDir();
    const model = runtime(dir);
    const { app, db } = makeHost({ provider: null, modelRuntime: model, dataDir: dir });

    const empty = await app.request("/v1/settings/providers", { headers: auth });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ providers: [], defaultProviderId: null });

    const created = await app.request("/v1/settings/providers", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        name: "公司网关",
        baseURL: "https://a.example.com/v1",
        model: "m-a",
        apiKey: "sk-company-1111",
      }),
    });
    expect(created.status).toBe(201);
    const createdText = await created.clone().text();
    // 明文密钥一步都不出宿主进程
    expect(createdText).not.toContain("sk-company-1111");
    const first = ((await created.json()) as { provider: { id: string; isDefault: boolean; keyTail: string } }).provider;
    expect(first.isDefault).toBe(true);
    expect(first.keyTail).toBe("1111");

    // 校验失败 400：地址不是 http(s)
    const bad = await app.request("/v1/settings/providers", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "坏网关", baseURL: "ftp://x", model: "m" }),
    });
    expect(bad.status).toBe(400);

    const second = await app.request("/v1/settings/providers", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "个人网关", baseURL: "https://b.example.com/v1", model: "m-b", apiKey: "sk-personal-2222" }),
    });
    expect(second.status).toBe(201);
    const secondId = ((await second.json()) as { provider: { id: string } }).provider.id;

    const patched = await app.request(`/v1/settings/providers/${secondId}`, {
      method: "PATCH",
      headers: auth,
      body: JSON.stringify({ name: "个人网关", baseURL: "https://c.example.com/v1", model: "m-c" }),
    });
    expect(patched.status).toBe(200);
    const patchedBody = (await patched.json()) as { provider: { baseURL: string; keyTail: string } };
    expect(patchedBody.provider.baseURL).toBe("https://c.example.com/v1");
    // 没传 apiKey = 密钥不动
    expect(patchedBody.provider.keyTail).toBe("2222");

    expect(
      (
        await app.request("/v1/settings/providers/不存在", {
          method: "PATCH",
          headers: auth,
          body: JSON.stringify({ name: "x", baseURL: "https://x.example.com/v1", model: "m" }),
        })
      ).status,
    ).toBe(404);

    // 默认网关删不掉；先设另一个为默认，再删就行
    expect(
      (await app.request(`/v1/settings/providers/${first.id}`, { method: "DELETE", headers: auth })).status,
    ).toBe(409);
    const madeDefault = await app.request(`/v1/settings/providers/${secondId}/default`, {
      method: "POST",
      headers: auth,
    });
    expect(madeDefault.status).toBe(200);
    const madeBody = (await madeDefault.json()) as { defaultProviderId: string };
    expect(madeBody.defaultProviderId).toBe(secondId);
    expect(
      (await app.request(`/v1/settings/providers/${first.id}`, { method: "DELETE", headers: auth })).status,
    ).toBe(200);

    const left = await app.request("/v1/settings/providers", { headers: auth });
    const leftBody = (await left.json()) as { providers: Array<{ id: string }>; defaultProviderId: string };
    expect(leftBody.providers.map((p) => p.id)).toEqual([secondId]);
    expect(leftBody.defaultProviderId).toBe(secondId);
    db.close();
  });

  it("测试连接探的是那个网关自己的地址，密钥只回结论不回明文", async () => {
    const dir = tempDir();
    const calls: string[] = [];
    const fakeFetch = ((url: string | URL | Request) => {
      calls.push(String(url));
      return Promise.resolve(
        new Response(JSON.stringify({ data: [{ id: "a" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }) as unknown as typeof fetch;
    const model = runtime(dir, fakeFetch);
    const { app, db } = makeHost({ provider: null, modelRuntime: model, dataDir: dir });
    const created = await app.request("/v1/settings/providers", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "A", baseURL: "https://a.example.com/v1", model: "m", apiKey: "sk-a-0001" }),
    });
    const id = ((await created.json()) as { provider: { id: string } }).provider.id;

    const tested = await app.request(`/v1/settings/providers/${id}/test`, { method: "POST", headers: auth });
    expect(tested.status).toBe(200);
    const body = (await tested.json()) as { ok: boolean; message: string };
    expect(body.ok).toBe(true);
    expect(body.message).not.toContain("sk-a-0001");
    expect(calls).toEqual(["https://a.example.com/v1/models"]);
    db.close();
  });
});

