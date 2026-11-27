import { describe, expect, it } from "vitest";
import { forgetTool, recallMemoryTool, rememberTool } from "../src/builtin-memory.js";
import type { MemoryHandle, ToolContext } from "../src/types.js";

/**
 * 记忆工具的三条回执文案。
 *
 * 这些字是**给模型看的**，不是日志：它读到"这条和你之前记的某某有点像"才会去核对，
 * 读到"已经有了"才知道没重复写。写错一个字，它就会把同一个话题记成两件事，
 * 而且永远不会去查哪个才是现在的。
 */

function context(memory: MemoryHandle | undefined): ToolContext {
  return {
    workspaceRoot: process.cwd(),
    tier: "workspace",
    signal: new AbortController().signal,
    ...(memory === undefined ? {} : { memory }),
  };
}

function fakeMemory(overrides: Partial<MemoryHandle> = {}): MemoryHandle {
  return {
    append: () => ({ deduped: false, total: 1 }),
    remove: () => ({ removed: true, total: 0 }),
    count: () => 1,
    list: () => [],
    ...overrides,
  };
}

describe("remember 的回执", () => {
  it("记下来时说清现在一共几条", async () => {
    const result = await rememberTool.execute(
      { content: "我用 Windows" },
      context(fakeMemory({ append: () => ({ deduped: false, total: 3 }) })),
    );
    expect(result.content).toContain("记住了");
    expect(result.content).toContain("一共 3 条");
  });

  it("内容已经有了时说「没有重复写」，不是「已记住」——后者让人以为覆盖了什么", async () => {
    const result = await rememberTool.execute(
      { content: "我用 Windows" },
      context(fakeMemory({ append: () => ({ deduped: true, total: 2 }) })),
    );
    expect(result.content).toContain("已经有了");
    expect(result.content).toContain("没有重复写");
  });

  it("标了重要时说明它会每轮都带上", async () => {
    const result = await rememberTool.execute(
      { content: "不要用 emoji", pinned: true },
      context(fakeMemory()),
    );
    expect(result.content).toContain("每次对话都会带上");
  });

  it("有冲突时点名是哪一条，但不替用户删旧的", async () => {
    const result = await rememberTool.execute(
      { content: "我用 Windows 11" },
      context(
        fakeMemory({
          append: () => ({ deduped: false, total: 2, conflictsWith: ["我用 Windows 10"] }),
        }),
      ),
    );
    expect(result.content).toContain("有点像");
    expect(result.content).toContain("我用 Windows 10");
    // 关键：不能出现"已经删掉旧的"这类话——"情况变了"和"之前记错了"在文本上长得一样
    expect(result.content).toContain("两条都留着");
    expect(result.content).not.toContain("删掉旧的");
  });

  it("多条冲突时只说第一条 + 数量", async () => {
    const result = await rememberTool.execute(
      { content: "周会改周二" },
      context(
        fakeMemory({
          append: () => ({ deduped: false, total: 4, conflictsWith: ["周会周一", "周会二楼", "周会十点"] }),
        }),
      ),
    );
    expect(result.content).toContain("周会周一");
    expect(result.content).toContain("等 3 条");
  });

  it("宿主判定像密钥时把原话交给模型，并说清「没记成」", async () => {
    const result = await rememberTool.execute(
      { content: "我的 key 是 sk-e2edummykeydonotuse0123456789012345" },
      context(
        fakeMemory({
          append: () => ({
            blocked: true,
            reason: "这条像密钥（sk- 开头的 API Key），没记。",
            total: 2,
          }),
        }),
      ),
    );
    // reason 是宿主写的原话：模型照它才知道"该换个说法记"
    expect(result.content).toContain("这条像密钥");
    expect(result.content).toContain("没记成");
    expect(result.content).toContain("2 条");
    // 不许出现"记住了"：那会让模型以为已经记上，之后照着幻觉编一个 key 给用户
    expect(result.content).not.toContain("记住了");
  });

  it("宿主没提供记忆服务时明说，不假装写成功", async () => {
    await expect(rememberTool.execute({ content: "x" }, context(undefined))).rejects.toThrow("记忆服务");
  });
});

describe("recall / forget 的回执", () => {
  it("recall 按关键词过滤，命中时说有几条", async () => {
    const list = [
      { content: "我用 Windows", category: "fact" as const, pinned: false, updatedAt: 1 },
      { content: "不要用 emoji", category: "preference" as const, pinned: true, updatedAt: 2 },
    ];
    const hit = await recallMemoryTool.execute({ query: "windows" }, context(fakeMemory({ list: () => list })));
    expect(hit.content).toContain("有 1 条提到");
    expect(hit.content).toContain("我用 Windows");
    expect(hit.content).not.toContain("emoji");

    const missing = await recallMemoryTool.execute({ query: "火星" }, context(fakeMemory({ list: () => list })));
    expect(missing.content).toContain("没有哪条记忆提到");
    // 查不到时给下一步：不填 query 能看全部
    expect(missing.content).toContain("一共记得 2 条");
  });

  it("forget 匹配不上时说清「差一个字都不行」", async () => {
    const miss = await forgetTool.execute(
      { content: "我用 windows 11" },
      context(fakeMemory({ remove: () => ({ removed: false, total: 2 }) })),
    );
    expect(miss.content).toContain("没找到");
    expect(miss.content).toContain("差一个字");
  });
});
