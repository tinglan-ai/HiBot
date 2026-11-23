import { describe, expect, it } from "vitest";
import {
  SESSION_SUMMARY_MAX_CHARS,
  SUMMARY_SEPARATOR,
  TURN_SUMMARY_MAX_CHARS,
  TURN_SUMMARY_MIN_USER_CHARS,
  mergeSummary,
  summarizeTurn,
} from "../src/session-summary.js";

/**
 * 会话摘要（短期记忆层）的纯规则。
 *
 * 这里**不接模型、不接库**：所有分支都是确定性的输入输出，边界情况（空会话、
 * 短轮次、坏数据、超长）能直接喂进来。宿主那边什么时候调、从哪几条消息拼 —— 
 * 留给回合收尾处的接线，不在这个文件的职责里。
 */

/** 字数按码点算，与被测函数同一口径（按 UTF-16 码元算会把 emoji 当两个字） */
const lengthOf = (text: string): number => Array.from(text).length;

/** 每段 101 字：4 段就超过 400，正好用来验"超长砍最老的一段" */
const segment = (n: number): string => `第 ${n} 段${"很长".repeat(48)}`;

describe("summarizeTurn：太短的一轮不生成", () => {
  it("空会话返回 null：什么都没发生，不该往库里写一条噪音", () => {
    expect(summarizeTurn({})).toBeNull();
    expect(summarizeTurn({ userText: "   \n\t " })).toBeNull();
    // 只有一段空的回复也算"什么都没发生"：摘要说的是这一轮，不是回复的长度
    expect(summarizeTurn({ userText: "", assistantText: "   " })).toBeNull();
  });

  it("用户话不到 8 字且没调工具，不生成——哪怕 Bot 回了一大段", () => {
    expect(summarizeTurn({ userText: "帮我看看", assistantText: "好的，我看了，一切正常。" })).toBeNull();
    // 边界：7 个字不生成
    expect(summarizeTurn({ userText: "看一下这个目录" })).toBeNull();
    expect(TURN_SUMMARY_MIN_USER_CHARS).toBe(8);
  });

  it("刚好 8 字就生成", () => {
    expect(summarizeTurn({ userText: "看一下这个目录吧" })).toBe("帮他查");
  });

  it("用户话再短，只要调过工具就生成——那一轮确实动过手", () => {
    expect(summarizeTurn({ userText: "继续", toolNames: ["list_dir"] })).toBe("帮他看目录");
    // 空白工具名不算"调了工具"，否则一个脏数组就能把短轮次的门槛绕过去
    expect(summarizeTurn({ userText: "继续", toolNames: ["", "  "] })).toBeNull();
  });
});

describe("summarizeTurn：长轮次压成一句话", () => {
  it("工具出动作、用户话里出路径、回复首句出结论", () => {
    expect(
      summarizeTurn({
        userText: "帮我看一下 D:\\项目 下的目录结构，说说有几个包",
        assistantText: "目录下有 3 个包。其余都是脚本目录，不用管。",
        toolNames: ["list_dir"],
      }),
    ).toBe("帮他看目录「D:\\项目」，回复「目录下有 3 个包」");
  });

  it("没有工具时动作取用户最后一句的意图动词", () => {
    expect(
      summarizeTurn({
        // 前一句是背景，意图在最后一句
        userText: "我在重构导出那块，先别动。你帮我跑一下测试看看有没有挂",
        assistantText: "12 个测试全过。",
      }),
    ).toBe("帮他跑，回复「12 个测试全过」");
  });

  it("工具去重、保序、最多 3 个；没登记的工具叫「调用工具」", () => {
    expect(
      summarizeTurn({
        userText: "帮我把这个目录整理一下",
        toolNames: ["read_file", "read_file", "list_dir", "my_plugin", "run_command", "write_file"],
      }),
    ).toBe("帮他读文件、看目录、调用工具");
  });

  it("回复以标题开头时跳过标题行：章节名不是结论", () => {
    expect(
      summarizeTurn({
        userText: "帮我看一下这段日志为什么报错",
        assistantText: "## 结论\n缺少一个环境变量。详情见下。",
      }),
    ).toBe("帮他查，回复「缺少一个环境变量」");
  });

  it("意图表按顺序命中：「构建」算跑，它压过同一句里的「看」", () => {
    // 这条不是随口定的：优先级写在 INTENT_RULES 的注释里，改顺序就会看到这条红
    expect(summarizeTurn({ userText: "你帮我看看构建为什么失败了" })).toBe("帮他跑");
  });

  it("单句永远不超过 120 字（超长的路径会把它顶爆，所以必须截）", () => {
    // 200 字的一级目录名：路径本身就能把一句话撑到 200+ 字
    const summary = summarizeTurn({
      userText: `看一下 D:\\${"层".repeat(200)} 为什么是空的`,
      assistantText: "因为权限不够。详情见日志。",
    });
    expect(summary).not.toBeNull();
    // 预算把省略号也算进去：结果恰好占满 120 而不是 121
    expect(lengthOf(summary ?? "")).toBe(TURN_SUMMARY_MAX_CHARS);
    expect(summary?.endsWith("…")).toBe(true);
    expect(TURN_SUMMARY_MAX_CHARS).toBe(120);
  });
});

describe("mergeSummary：追加而不是覆盖", () => {
  it("新的一句接在旧摘要后面，用「；」隔开", () => {
    const first = "帮你看目录「D:\\项目」，回复「有 3 个包」";
    const second = "帮他改「notes.md」，回复「改好了」";
    expect(mergeSummary(first, second)).toBe(`${first}${SUMMARY_SEPARATOR}${second}`);
  });

  it("还没有摘要时就是这一句（null 与空串都算「没有」）", () => {
    expect(mergeSummary(null, "第一句")).toBe("第一句");
    expect(mergeSummary("", "第一句")).toBe("第一句");
    expect(mergeSummary("   ", "第一句")).toBe("第一句");
  });

  it("新的一句是空的：旧摘要原样保留，不留下多余的分隔符", () => {
    expect(mergeSummary("旧的一句", "")).toBe("旧的一句");
    expect(mergeSummary("旧的一句", "   ")).toBe("旧的一句");
    expect(mergeSummary(null, "")).toBe("");
  });
});

describe("mergeSummary：超长从最老的一段砍起", () => {
  it("总长超过 400 就丢掉最老的一段，最新的一段必须在", () => {
    const previous = [1, 2, 3, 4].map(segment).join(SUMMARY_SEPARATOR);
    const merged = mergeSummary(previous, "最新一段");

    expect(lengthOf(merged)).toBeLessThanOrEqual(SESSION_SUMMARY_MAX_CHARS);
    expect(merged.endsWith("最新一段")).toBe(true);
    // 最老的第 1 段被砍掉，第 2 段开始
    expect(merged.startsWith(segment(2))).toBe(true);
    expect(merged.includes(segment(1))).toBe(false);
  });

  it("单段自己就超长时也被截断：400 字是契约，不因为只有一段就放行", () => {
    const merged = mergeSummary(null, "长".repeat(1000));
    expect(lengthOf(merged)).toBe(SESSION_SUMMARY_MAX_CHARS);
    expect(merged.endsWith("…")).toBe(true);
  });

  it("没超长时一个字都不砍", () => {
    const previous = [segment(1), segment(2)].join(SUMMARY_SEPARATOR);
    expect(mergeSummary(previous, "新的。")).toBe(`${previous}${SUMMARY_SEPARATOR}新的。`);
  });
});

describe("坏数据不崩", () => {
  it("字段缺失、全空白、只有分隔符，都退化成能用的东西而不是抛错", () => {
    expect(summarizeTurn({})).toBeNull();
    expect(mergeSummary("；；；", "新的一句")).toBe("新的一句");
    expect(mergeSummary(`旧的一段${SUMMARY_SEPARATOR}${SUMMARY_SEPARATOR}${SUMMARY_SEPARATOR}另一段`, "新")).toBe(
      `旧的一段${SUMMARY_SEPARATOR}另一段${SUMMARY_SEPARATOR}新`,
    );
  });

  it("乱码、控制字符、半个代理对、超长文本都不会让它抛", () => {
    // \uD800 是半个代理对（从别处截断来的标题就是这样）：Array.from 会原样留着它，
    // 按码元切字符串则可能真的切出它，两种都不该进异常分支
    const nasty = "看\u0000一下\uD800这个\t目录怎么样";
    expect(() => summarizeTurn({ userText: nasty, assistantText: nasty, toolNames: [nasty] })).not.toThrow();
    expect(() => mergeSummary(nasty, nasty)).not.toThrow();
    expect(lengthOf(mergeSummary(nasty, nasty))).toBeLessThanOrEqual(SESSION_SUMMARY_MAX_CHARS);

    const huge = "看".repeat(100_000);
    const summary = summarizeTurn({ userText: huge, assistantText: huge });
    expect(summary).not.toBeNull();
    expect(lengthOf(summary ?? "")).toBeLessThanOrEqual(TURN_SUMMARY_MAX_CHARS);
  });
});
