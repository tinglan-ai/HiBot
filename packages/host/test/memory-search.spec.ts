import { describe, expect, it } from "vitest";
import { MemorySearchResponse } from "@hibot/protocol";
import { auth, makeHost } from "./helpers.js";

describe("memory search", () => {
  it("实时读取文件、校验查询并钳制 limit", async () => {
    const { app, memory, db } = makeHost();
    memory.writeMarkdown("default", "# memory\n- 项目预算采用季度复盘\n- 会议安排在周五\n");
    const url = "/v1/agents/default/memory/search?q=预算&limit=999";
    const first = await app.request(url, { headers: auth });
    expect(first.status).toBe(200);
    const firstBody = MemorySearchResponse.parse(await first.json());
    expect(firstBody.entries[0]).toMatchObject({ content: "项目预算采用季度复盘", score: expect.any(Number) });
    memory.writeMarkdown("default", "# memory\n- 预算改为月度复盘\n");
    const updatedBody = MemorySearchResponse.parse(await (await app.request(url, { headers: auth })).json());
    expect(updatedBody.entries[0]?.content).toBe("预算改为月度复盘");
    expect((await app.request("/v1/agents/default/memory/search?q=", { headers: auth })).status).toBe(400);
    expect((await app.request(`/v1/agents/default/memory/search?q=${"长".repeat(201)}`, { headers: auth })).status).toBe(400);
    db.close();
  });
});
