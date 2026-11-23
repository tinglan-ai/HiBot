import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryService, type MemoryService } from "../src/memory.js";

/**
 * 长期记忆的存储层。
 *
 * 要盯住的是三件容易被"顺手做错"的事：
 * 1. 文件是真相——用户手写的东西不能被我们吃掉；
 * 2. 去重是按内容精确匹配，不是模糊相似（模糊相似会悄悄吞掉"情况变了"的新记忆）；
 * 3. 写之前留快照，回滚之后还能再回滚。
 */

const dirs: string[] = [];

function fresh(): { home: string; memory: MemoryService } {
  const home = mkdtempSync(join(tmpdir(), "hibot-memory-"));
  dirs.push(home);
  return { home, memory: createMemoryService(home) };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("记一条", () => {
  it("空文件第一次写：建出带说明的头部 + 一行条目", () => {
    const { home, memory } = fresh();
    const result = memory.append("default", { content: "用户的时区是 Asia/Shanghai", category: "fact" });
    expect(result.deduped).toBe(false);
    expect(result.store.entries).toHaveLength(1);
    expect(result.store.entries[0]?.content).toBe("用户的时区是 Asia/Shanghai");
    expect(result.store.entries[0]?.category).toBe("fact");
    const onDisk = readFileSync(join(home, "memory", "default.md"), "utf8");
    expect(onDisk).toContain("# HiBot 的记忆");
    expect(onDisk).toContain("- 用户的时区是 Asia/Shanghai");
  });

  it("一模一样的内容不写第二遍：重复记忆既吃 token 又没有新信息", () => {
    const { memory } = fresh();
    memory.append("default", { content: "他喜欢简洁" });
    const again = memory.append("default", { content: "  他喜欢简洁  " });
    expect(again.deduped).toBe(true);
    expect(again.store.entries).toHaveLength(1);
  });

  it("只是多了空白的同一句话也算同一条（先归一化再比）", () => {
    const { memory } = fresh();
    memory.append("default", { content: "用 pnpm 不用 npm" });
    expect(memory.append("default", { content: "用  pnpm   不用 npm" }).deduped).toBe(true);
  });

  it("超长的内容掐到 500 字：一条记忆只讲一件事，写成长的应该拆开", () => {
    const { memory } = fresh();
    const result = memory.append("default", { content: "字".repeat(800) });
    expect([...(result.entry.content)].length).toBe(500);
  });

  it("空内容直接拒，不写一条空记忆", () => {
    const { memory } = fresh();
    expect(() => memory.append("default", { content: "   " })).toThrow();
  });
});

describe("文件是真相", () => {
  it("用户手写的分组标题不会被删条目时吃掉", () => {
    const { home, memory } = fresh();
    memory.append("default", { content: "第一条" });
    // 模拟用户用记事本加了一个标题和一条自己写的记忆
    const path = join(home, "memory", "default.md");
    const edited = `${readFileSync(path, "utf8")}\n## 我自己加的\n\n- 手动写的第四条\n`;
    writeFileSync(path, edited, "utf8");

    memory.remove("default", "第一条");
    const after = readFileSync(path, "utf8");
    expect(after).not.toContain("- 第一条");
    expect(after).toContain("## 我自己加的");
    expect(after).toContain("- 手动写的第四条");
  });

  it("手写的行没有元数据也能读：当「其它 / 现在」处理，不报错", () => {
    const { home, memory } = fresh();
    mkdirSync(join(home, "memory"), { recursive: true });
    writeFileSync(join(home, "memory", "default.md"), "- 用户手写的一条\n", "utf8");
    const store = memory.read("default");
    expect(store.entries).toHaveLength(1);
    expect(store.entries[0]?.category).toBe("other");
    expect(store.entries[0]?.pinned).toBe(false);
  });

  it("改坏一行不影响其它行", () => {
    const { home, memory } = fresh();
    mkdirSync(join(home, "memory"), { recursive: true });
    writeFileSync(join(home, "memory", "default.md"), "这不是列表\n- 正常一条\n### 标题\n", "utf8");
    expect(memory.read("default").entries.map((e) => e.content)).toEqual(["正常一条"]);
  });
});

describe("版本与回滚", () => {
  it("每次写之前留一份快照，list 出来按新到旧", () => {
    const { memory } = fresh();
    memory.append("default", { content: "第一版" });
    memory.append("default", { content: "第二版" });
    const versions = memory.versions("default");
    expect(versions.length).toBeGreaterThanOrEqual(1);
    // 第一版那份快照里应该只有"第一版"
    const stamps = versions.map((v) => v.stamp);
    expect(stamps).toEqual(stamps.toSorted().toReversed());
  });

  it("回滚把内容换回去，而且回滚本身也留一份快照（可以再撤）", () => {
    const { memory } = fresh();
    // 第一次写不留快照——那时还没有"旧内容"可留。这条也是被测试逼出来的行为：
    // 第二条 append 写的快照里才是"只有第一版"的那个状态
    memory.append("default", { content: "第一版" });
    expect(memory.versions("default")).toEqual([]);
    memory.append("default", { content: "第二版" });
    expect(memory.read("default").entries.map((e) => e.content)).toContain("第二版");

    const before = memory.versions("default")[0]?.stamp;
    if (before === undefined) throw new Error("应该有快照");
    const restored = memory.restore("default", before);
    expect(restored.entries.map((e) => e.content)).toEqual(["第一版"]);
    // 回滚之前的那份"第二版"也被留下来了
    expect(memory.versions("default").length).toBeGreaterThanOrEqual(2);
  });

  it("回滚到不存在的快照明确抛错，不是静默什么都不做", () => {
    const { memory } = fresh();
    memory.append("default", { content: "一条" });
    expect(() => memory.restore("default", "1999-01-01T00-00-00-000Z")).toThrow();
  });

  it("快照标识里有路径分隔符直接拒——那是穿越", () => {
    const { memory } = fresh();
    expect(() => memory.restore("default", "../../etc/passwd")).toThrow();
  });
});

describe("注入", () => {
  it("重要的先上，按预算截断，并说清还有多少条没显示", () => {
    const { memory } = fresh();
    memory.append("default", { content: "普通的一条", category: "fact" });
    memory.append("default", { content: "绝对不要用 emoji", pinned: true, category: "preference" });
    // 预算只够放一条：「- 绝对不要用 emoji（重要）」约 16 个字符
    const text = memory.forPrompt("default", 20);
    expect(text).toContain("绝对不要用 emoji");
    expect(text).toContain("【你记得这些】");
    expect(text).toContain("还有 1 条没显示");
  });

  it("没有记忆时返回空串：系统提示里不该多出一段空标题", () => {
    const { memory } = fresh();
    expect(memory.forPrompt("default", 2000)).toBe("");
  });
});

describe("agentId 安全", () => {
  it("带路径分隔符的 agentId 直接拒：它会拼进文件路径", () => {
    const { memory } = fresh();
    expect(() => memory.read("../secret")).toThrow();
    expect(() => memory.read("a/b")).toThrow();
    expect(() => memory.append("../../x", { content: "y" })).toThrow();
  });
});
