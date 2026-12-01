import { existsSync, mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { auth, makeHost } from "./helpers.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "hibot-context-"));
}

describe("上下文压缩设置", () => {
  it("默认开启，PUT 后 GET 与重启后的宿主都保留开关", async () => {
    const dataDir = tempDir();
    const first = makeHost({ dataDir });
    expect(await (await first.app.request("/v1/settings/context", { headers: auth })).json()).toEqual({ compactionEnabled: true });
    const saved = await first.app.request("/v1/settings/context", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ compactionEnabled: false }),
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ compactionEnabled: false });
    expect(existsSync(join(dataDir, "context.json"))).toBe(true);
    first.db.close();

    const second = makeHost({ dataDir });
    expect(await (await second.app.request("/v1/settings/context", { headers: auth })).json()).toEqual({ compactionEnabled: false });
    second.db.close();
  });

  it("拒绝非布尔值且不落脏配置", async () => {
    const dataDir = tempDir();
    const host = makeHost({ dataDir });
    for (const value of ["false", 0, null, undefined]) {
      const response = await host.app.request("/v1/settings/context", {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ compactionEnabled: value }),
      });
      expect(response.status).toBe(400);
    }
    expect(await (await host.app.request("/v1/settings/context", { headers: auth })).json()).toEqual({ compactionEnabled: true });
    host.db.close();
  });

  it("写入目录冲突时返回 500", async () => {
    const dataDir = tempDir();
    mkdirSync(join(dataDir, "context.json"));
    const host = makeHost({ dataDir });
    const response = await host.app.request("/v1/settings/context", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ compactionEnabled: false }),
    });
    expect(response.status).toBe(500);
    host.db.close();
  });
});
