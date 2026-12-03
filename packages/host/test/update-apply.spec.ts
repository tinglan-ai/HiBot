import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createUpdateRoutes } from "../src/routes/update.js";
import {
  PENDING_TTL_MS,
  clearReady,
  hashFile,
  pendingPath,
  readPending,
  readReady,
  readyPath,
  writePending,
  writeReady,
} from "../src/update-apply.js";

const root = mkdtempSync(join(tmpdir(), "hibot-update-apply-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** hashFile 的"hello" 标准值：写死它，才证明算的是 sha512 而不是随便一个摘要 */
const HELLO_SHA512 = "m3HSJL1i83hdltRq0+o9czGb+8KJDKra4t/3JRlnPKcjI8PZm6XBHXx6zG4UuMXaDEZjR1wuXDre9G9zvN7AQw==";

describe("hashFile", () => {
  it("算出来是 sha512 的 base64，口径与清单一致", async () => {
    const file = join(root, "hello.txt");
    writeFileSync(file, "hello");
    expect(await hashFile(file)).toBe(HELLO_SHA512);
  });

  it("文件不存在时拒绝，不返回空摘要", async () => {
    await expect(hashFile(join(root, "missing.bin"))).rejects.toThrow();
  });
});

describe("待装记录", () => {
  it("写进去能读回来", async () => {
    const dir = mkdtempSync(join(root, "ready-"));
    await writeReady(dir, { version: "0.2.0", path: join(dir, "a.exe"), sha512: "x", downloadedAt: "2026-11-27T00:00:00.000Z" });
    const back = await readReady(dir);
    expect(back?.version).toBe("0.2.0");
    expect(back?.path).toBe(join(dir, "a.exe"));
  });

  it("没有记录时是 null，不是抛错", async () => {
    const dir = mkdtempSync(join(root, "empty-"));
    expect(await readReady(dir)).toBeNull();
  });

  it("半个记录（缺字段）当成没有：坏记录比没有更危险", async () => {
    const dir = mkdtempSync(join(root, "half-"));
    writeFileSync(readyPath(dir), JSON.stringify({ version: "0.2.0" }));
    expect(await readReady(dir)).toBeNull();
    writeFileSync(readyPath(dir), "{ 这不是 JSON");
    expect(await readReady(dir)).toBeNull();
  });

  it("clearReady 之后读不到", async () => {
    const dir = mkdtempSync(join(root, "clear-"));
    await writeReady(dir, { version: "1", path: "p", sha512: "s", downloadedAt: "d" });
    await clearReady(dir);
    expect(await readReady(dir)).toBeNull();
  });
});

describe("待装标记（安装器读的那一份）", () => {
  it("写进去能读回来", async () => {
    const dir = mkdtempSync(join(root, "pending-"));
    await writePending(dir, { version: "0.2.0", installDir: "C:\\Apps\\HiBot", pid: 4321, requestedAt: new Date().toISOString() });
    const back = await readPending(dir);
    expect(back?.installDir).toBe("C:\\Apps\\HiBot");
    expect(back?.pid).toBe(4321);
  });

  it("过期就删掉并返回 null：否则下次双击安装包会静默装一个老版本", async () => {
    const dir = mkdtempSync(join(root, "stale-"));
    const long = new Date(Date.now() - PENDING_TTL_MS - 60_000).toISOString();
    await writePending(dir, { version: "0.2.0", installDir: "C:\\Apps", pid: 1, requestedAt: long });
    expect(await readPending(dir)).toBeNull();
    expect(await readPending(dir)).toBeNull();
  });

  it("字段不全就删掉", async () => {
    const dir = mkdtempSync(join(root, "bad-"));
    writeFileSync(pendingPath(dir), JSON.stringify({ version: "0.2.0" }));
    expect(await readPending(dir)).toBeNull();
  });
});

/** 只造路由、不起服务器：apply 的全部判定都是纯逻辑 + 一次文件读写 */
function routesFor(deps: {
  dir: string;
  applyUpdate?: (input: { setupPath: string; version: string }) => Promise<void>;
}) {
  return createUpdateRoutes({
    dataDir: deps.dir,
    version: "0.1.0",
    ...(deps.applyUpdate === undefined ? {} : { applyUpdate: deps.applyUpdate }),
  });
}

describe("POST /v1/update/apply", () => {

  it("没下载过就说清要先下载", async () => {
    const dir = mkdtempSync(join(root, "apply-empty-"));
    const res = await routesFor({ dir }).request("/v1/update/apply", { method: "POST" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { state: string; reason: string };
    expect(body.state).toBe("unavailable");
    expect(body.reason).toContain("还没有下载好的更新包");
  });

  it("宿主单独跑（没有注入 applyUpdate）时说实话，不假装在装", async () => {
    const dir = mkdtempSync(join(root, "apply-cli-"));
    const setup = join(dir, "update.zip");
    writeFileSync(setup, "fake");
    await writeReady(dir, { version: "0.2.0", path: setup, sha512: HELLO_SHA512, downloadedAt: new Date().toISOString() });
    const res = await routesFor({ dir }).request("/v1/update/apply", { method: "POST" });
    const body = (await res.json()) as { state: string; reason: string };
    expect(body.state).toBe("unavailable");
    expect(body.reason).toContain("手动运行");
  });

  it("文件不见了就清掉记录，不让用户点第二次才明白", async () => {
    const dir = mkdtempSync(join(root, "apply-gone-"));
    await writeReady(dir, {
      version: "0.2.0",
      path: join(dir, "nope.exe"),
      sha512: HELLO_SHA512,
      downloadedAt: new Date().toISOString(),
    });
    const res = await routesFor({ dir, applyUpdate: async () => undefined }).request("/v1/update/apply", { method: "POST" });
    const body = (await res.json()) as { state: string; reason: string };
    expect(body.reason).toContain("不见了");
    expect(await readReady(dir)).toBeNull();
  });

  it("摘要对不上就删记录：这是被换过，不是网络问题", async () => {
    const dir = mkdtempSync(join(root, "apply-swap-"));
    const setup = join(dir, "update.zip");
    writeFileSync(setup, "hello");
    await writeReady(dir, { version: "0.2.0", path: setup, sha512: "别的摘要", downloadedAt: new Date().toISOString() });
    let called = false;
    const res = await routesFor({
      dir,
      applyUpdate: async () => {
        called = true;
      },
    }).request("/v1/update/apply", { method: "POST" });
    const body = (await res.json()) as { state: string; reason: string };
    expect(body.reason).toContain("对不上");
    expect(called).toBe(false);
    expect(await readReady(dir)).toBeNull();
  });

  it("正常路径：202 + 回调拿到的是校验过的那个包", async () => {
    const dir = mkdtempSync(join(root, "apply-ok-"));
    const setup = join(dir, "update.zip");
    writeFileSync(setup, "hello");
    await writeReady(dir, { version: "0.2.0", path: setup, sha512: HELLO_SHA512, downloadedAt: new Date().toISOString() });
    const calls: Array<{ setupPath: string; version: string }> = [];
    const res = await routesFor({
      dir,
      applyUpdate: async (input) => {
        calls.push(input);
      },
    }).request("/v1/update/apply", { method: "POST" });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { state: string; version: string };
    expect(body.state).toBe("applying");
    expect(body.version).toBe("0.2.0");
    expect(calls).toEqual([{ setupPath: setup, version: "0.2.0" }]);
  });

  it("安装器起不来时如实说，不留在 202 假装在装", async () => {
    const dir = mkdtempSync(join(root, "apply-fail-"));
    const setup = join(dir, "update.zip");
    writeFileSync(setup, "hello");
    await writeReady(dir, { version: "0.2.0", path: setup, sha512: HELLO_SHA512, downloadedAt: new Date().toISOString() });
    const res = await routesFor({
      dir,
      applyUpdate: async () => {
        throw new Error("权限不够");
      },
    }).request("/v1/update/apply", { method: "POST" });
    const body = (await res.json()) as { state: string; reason: string };
    expect(body.state).toBe("unavailable");
    expect(body.reason).toContain("权限不够");
  });
});
