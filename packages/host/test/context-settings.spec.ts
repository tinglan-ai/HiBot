import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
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
    expect(await (await first.app.request("/v1/settings/context", { headers: auth })).json()).toEqual({ compactionEnabled: true, artifactRetentionDays: 30 });
    const saved = await first.app.request("/v1/settings/context", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ compactionEnabled: false, artifactRetentionDays: 7 }),
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ compactionEnabled: false, artifactRetentionDays: 7 });
    expect(existsSync(join(dataDir, "context.json"))).toBe(true);
    first.db.close();

    const second = makeHost({ dataDir });
    expect(await (await second.app.request("/v1/settings/context", { headers: auth })).json()).toEqual({ compactionEnabled: false, artifactRetentionDays: 7 });
    second.db.close();
  });

  it("坏的保留期回默认 30 天且不抛", async () => {
    const dir = tempDir();
    const host = makeHost({ dataDir: dir });
    for (const value of [0, -1, "abc", 1e9]) {
      writeFileSync(join(dir, "context.json"), JSON.stringify({ compactionEnabled: true, artifactRetentionDays: value }));
      expect(await (await host.app.request("/v1/settings/context", { headers: auth })).json())
        .toMatchObject({ artifactRetentionDays: 30 });
    }
    host.db.close();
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
    expect(await (await host.app.request("/v1/settings/context", { headers: auth })).json()).toEqual({ compactionEnabled: true, artifactRetentionDays: 30 });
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
