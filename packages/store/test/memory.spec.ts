import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryService, similarity, type MemoryService } from "../src/memory.js";

/**
 * 长期记忆的存储层。
 *
 * 要盯住的是四件容易被"顺手做错"的事：
 * 1. 文件是真相——用户手写的东西不能被我们吃掉；
 * 2. 去重只吞掉"说的就是同一件事"（≥0.92）；「像但不等」的那一段必须**两条都留并标出来**，
 *    自动删旧的等于把"情况变了"当成"之前写错了"（§5.4）；
 * 3. 冲突标记是算出来的，不写进文件——用户手改正文后标记要跟着变；
 * 4. 写之前留快照，回滚之后还能再回滚。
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

/**
 * 相似度这一档（《10-架构/03》§5.4）。
 *
 * 要钉的是那条不对称：判"重复"会丢东西，判"冲突"只是多标一下。
 * 所以阈值宁可让冲突多标一点，也不能把「情况变了」误吞成重复。
 */
describe("相似度：像与不像的分界", () => {
  it("只差大小写、空白、标点的是同一句：相似度为 1", () => {
    // 归一化就是为这个：这两条要是判成"不像"，用户每换一次大小写就多一条重复记忆
    expect(similarity("我用 Windows", "我用 windows")).toBe(1);
    expect(similarity("他喜欢简洁", "他喜欢简洁。")).toBe(1);
    expect(similarity("别用  emoji", "别用emoji")).toBe(1);
  });

  it("只改了一处、说的还是同一件事：落在冲突区间（0.75 ~ 0.92）", () => {
    const renamed = similarity("我用 Windows 11", "我用 Windows 10");
    expect(renamed).toBeGreaterThanOrEqual(0.75);
    expect(renamed).toBeLessThan(0.92);
  });

  it("一句话里多两个字也算「像但不等」：实测 0.8846（0.75 ~ 0.92）", () => {
    const longer = similarity(
      "用户的时区是 Asia/Shanghai，会议都按这个时间来",
      "用户的时区是 Asia/Shanghai，会议都按这个时间安排",
    );
    expect(longer).toBeGreaterThanOrEqual(0.75);
    expect(longer).toBeLessThan(0.92);
  });

  it("两件事：相似度为 0，谁也不会被标成冲突", () => {
    expect(similarity("我用 Windows", "项目叫 HiBot")).toBe(0);
  });

  it("空串、纯标点、超长文本都不崩，也不会把不相干的判成一样", () => {
    expect(similarity("", "")).toBe(1);
    expect(similarity("", "有内容的一条")).toBe(0);
    // 只剩标点的条目没有字面可比的东西：这里判成"像"就会悄悄吞掉用户随手敲的一行
    expect(similarity("。，，", "有内容的一条")).toBe(0);
    const long = "字".repeat(500);
    const value = similarity(long, long + "x");
    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
    expect(value).toBeLessThanOrEqual(1);
  });
});

describe("像但不等：两条都留，标出来让用户拍板", () => {
  const MEETING = "每周一上午十点在二楼小会议室开项目周会，时长半小时，所有人都要参加";
  const MOVED = "每周二上午十点在二楼小会议室开项目周会，时长半小时，所有人都要参加";

  it("冲突时新条目照写、旧的一条也不删，相似的旧正文交回来", () => {
    const { home, memory } = fresh();
    memory.append("default", { content: "我用 Windows 11" });
    const result = memory.append("default", { content: "我用 Windows 10" });
    expect(result.deduped).toBe(false);
    expect(result.conflictsWith).toEqual(["我用 Windows 11"]);
    // 两条都在文件里：删掉旧的就是把"昨天用 Windows 11"这段历史一起丢了
    expect(result.store.entries.map((entry) => entry.content)).toEqual([
      "我用 Windows 11",
      "我用 Windows 10",
    ]);
    const onDisk = readFileSync(join(home, "memory", "default.md"), "utf8");
    expect(onDisk).toContain("- 我用 Windows 11");
    expect(onDisk).toContain("- 我用 Windows 10");
  });

  it("冲突的两条都被标出来，而标记不落盘（下次解析重新算）", () => {
    const { home, memory } = fresh();
    memory.append("default", { content: MEETING });
    const result = memory.append("default", { content: MOVED });
    expect(result.store.entries.map((entry) => entry.conflicting)).toEqual([true, true]);
    // 文件里不能出现这个字段：用户手改正文之后，标记必须跟着正文重新算
    expect(readFileSync(join(home, "memory", "default.md"), "utf8")).not.toContain("conflicting");
    // 用户把旧那条删掉，剩下的就不该再被标——标记读的是正文，不是历史
    memory.remove("default", MEETING);
    expect(memory.read("default").entries.map((entry) => entry.conflicting)).toEqual([undefined]);
  });

  it("互不相干的两条：新增，谁都不带冲突标记", () => {
    const { memory } = fresh();
    memory.append("default", { content: "我用 Windows" });
    const result = memory.append("default", { content: "项目叫 HiBot" });
    expect(result.conflictsWith).toEqual([]);
    expect(result.store.entries.map((entry) => entry.conflicting)).toEqual([undefined, undefined]);
  });

  it("只差一个标点：判重复，不写第二遍，也不报冲突", () => {
    const { memory } = fresh();
    memory.append("default", { content: "别用 emoji。" });
    const again = memory.append("default", { content: "别用 emoji" });
    expect(again.deduped).toBe(true);
    expect(again.conflictsWith).toEqual([]);
    expect(again.store.entries).toHaveLength(1);
  });

  it("conflictsWith 最多 3 条：一条坏记忆不该把旧记忆刷一屏", () => {
    const { memory } = fresh();
    const alike = [
      "每周二上午十点在二楼小会议室开项目周会，时长半小时，所有人都要参加",
      "每周一上午十点半在二楼小会议室开项目周会，时长半小时，所有人都要参加",
      "每周一上午十点在三楼大会议室开项目周会，时长半小时，所有人都要参加",
      "每周一上午十点在二楼小会议室开项目周会，时长一小时，所有人都要参加",
    ];
    for (const content of alike) memory.append("default", { content });
    const result = memory.append("default", { content: MEETING });
    expect(result.deduped).toBe(false);
    expect(result.conflictsWith).toHaveLength(3);
    // 报 3 条不等于只留 3 条：新条目照写，旧的一条没少
    expect(result.store.entries).toHaveLength(5);
  });

  it("空内容照旧拒掉；纯标点与 500 字长条目都不会因为算相似度而崩", () => {
    const { memory } = fresh();
    expect(() => memory.append("default", { content: "   " })).toThrow();
    expect(() => memory.append("default", { content: "。，；" })).not.toThrow();
    expect(() => memory.append("default", { content: "字".repeat(500) })).not.toThrow();
    expect(memory.append("default", { content: "字".repeat(500) + "！" }).deduped).toBe(true);
  });
});
