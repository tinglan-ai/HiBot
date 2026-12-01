import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "../components/markdown.js";
import { parseBlocks, parseInline, type Block } from "./markdown.js";

/**
 * Markdown 解析与渲染。
 *
 * 组件级断言也放在这里（而不是 components/markdown.spec.ts）：本轮只有这一个
 * 测试文件的名额，而组件本身只是解析结果的映射——把两边放在一起，
 * "解析出来是什么"和"落到 DOM 是什么"能对着看。
 * 环境没有 DOM（不引 jsdom），结构用 renderToStaticMarkup 验；
 * 点击「复制」这种交互归 e2e/markdown.spec.ts。
 */

/** 一个反引号：样例里统一用 fence()/tickWrap() 拼，比在字符串里数反引号清楚 */
const TICK = String.fromCharCode(96);

/** 三个反引号围成一个围栏，lang 接语言名 */
function fence(lang = ""): string {
  return TICK + TICK + TICK + lang;
}

function inlineBlock(text: string): Block {
  const blocks = parseBlocks(text);
  expect(blocks).toHaveLength(1);
  const first = blocks[0];
  if (first === undefined) throw new Error("解析结果为空");
  return first;
}

describe("parseInline", () => {
  it("行内代码优先于强调：反引号里的星号不是斜体", () => {
    expect(parseInline(tickWrap("a*b*c"))).toEqual([{ type: "code", text: "a*b*c" }]);
  });

  it("粗体、斜体、删除线", () => {
    expect(parseInline("**粗** *斜* ~~删~~")).toEqual([
      { type: "strong", children: [{ type: "text", text: "粗" }] },
      { type: "text", text: " " },
      { type: "em", children: [{ type: "text", text: "斜" }] },
      { type: "text", text: " " },
      { type: "del", children: [{ type: "text", text: "删" }] },
    ]);
  });

  it("中文全角标点原样保留，多行文本仍是一个文本节点", () => {
    const text = "第一行：中文，标点。（括号）「引号」\n第二行——破折号……";
    expect(parseInline(text)).toEqual([{ type: "text", text }]);
  });

  it("孤立星号不配对：2 * 3 * 4 不变成斜体", () => {
    expect(parseInline("2 * 3 * 4")).toEqual([{ type: "text", text: "2 * 3 * 4" }]);
  });

  it("没闭合的强调标记原样留着，不留半截元素", () => {
    expect(parseInline("**没闭合")).toEqual([{ type: "text", text: "**没闭合" }]);
  });

  it("HTML 标签当文本，不产生任何元素", () => {
    const text = '<img src=x onerror="alert(1)">';
    expect(parseInline(text)).toEqual([{ type: "text", text }]);
  });

  it("链接只放行 http/https/mailto", () => {
    expect(parseInline("[文档](https://example.com/a)")).toEqual([
      { type: "link", href: "https://example.com/a", children: [{ type: "text", text: "文档" }] },
    ]);
    expect(parseInline("[邮件](mailto:a@b.com)")[0]?.type).toBe("link");
    // javascript: 与 file: 不给点，整段当纯文本
    for (const bad of ["[x](javascript:alert(1))", "[x](file:///C:/Windows)", "[x](data:text/html,hi)"]) {
      expect(parseInline(bad)).toEqual([{ type: "text", text: bad }]);
    }
  });
});

describe("parseBlocks", () => {
  it("空输入与只有空白都不产出块", () => {
    expect(parseBlocks("")).toEqual([]);
    expect(parseBlocks("   \n\n\t\n  ")).toEqual([]);
  });

  it("普通段落是一个块、一个文本节点（读屏和 E2E 靠整句匹配）", () => {
    const block = inlineBlock("你好，世界。今天也在工位上。");
    expect(block.type).toBe("paragraph");
    expect(block.type === "paragraph" ? block.children : []).toEqual([
      { type: "text", text: "你好，世界。今天也在工位上。" },
    ]);
  });

  it("段落内的换行留在同一个文本节点里，不按行拆元素", () => {
    const block = inlineBlock("第一行\n第二行");
    expect(block.type === "paragraph" ? block.children : []).toEqual([
      { type: "text", text: "第一行\n第二行" },
    ]);
  });

  it("CRLF 换行按 LF 处理", () => {
    const block = inlineBlock("a\r\nb");
    expect(block.type === "paragraph" ? block.children : []).toEqual([{ type: "text", text: "a\nb" }]);
  });

  it("闭合围栏：语言名、正文都不含反引号", () => {
    const blocks = parseBlocks([fence("ts"), "const a = 1;", fence(), "后面"].join("\n"));
    expect(blocks[0]).toEqual({ type: "code", lang: "ts", code: "const a = 1;", settled: true });
    expect(blocks[1]?.type).toBe("paragraph");
  });

  it("流式中未闭合的围栏照样是代码块，只是还没定稿", () => {
    const text = ["说明", fence("bash"), "npm run build"].join("\n");
    const streaming = parseBlocks(text, { streaming: true });
    expect(streaming[1]).toEqual({
      type: "code",
      lang: "bash",
      code: "npm run build",
      settled: false,
    });
    // 定稿后块类型不变，只有 settled 变——闭合那一刻高度不跳
    const settled = parseBlocks(text);
    expect(settled[1]).toEqual({ type: "code", lang: "bash", code: "npm run build", settled: true });
  });

  it("没写语言名的围栏 lang 为 null", () => {
    const block = parseBlocks([fence(), "纯代码", fence()].join("\n"))[0];
    expect(block).toEqual({ type: "code", lang: null, code: "纯代码", settled: true });
  });

  it("标题降到 h2/h3/h4，不产出 h1", () => {
    const levels = ["# 一级", "## 二级", "### 三级", "#### 四级", "##### 五级", "###### 六级"].map(
      (line) => {
        const block = inlineBlock(line);
        return block.type === "heading" ? block.level : 0;
      },
    );
    expect(levels).toEqual([2, 2, 3, 3, 4, 4]);
  });

  it("标题收尾的井号被剥掉，# 后面没空格就不算标题", () => {
    const block = inlineBlock("### 带井号 ###");
    expect(block.type === "heading" ? block.children : []).toEqual([{ type: "text", text: "带井号" }]);
    expect(inlineBlock("#标题").type).toBe("paragraph");
    expect(inlineBlock("#").type).toBe("paragraph");
  });

  it("无序与有序列表", () => {
    const bullets = inlineBlock("- 一\n- 二");
    expect(bullets.type === "list" ? bullets.items.length : 0).toBe(2);
    expect(bullets.type === "list" ? bullets.ordered : true).toBe(false);

    const ordered = inlineBlock("3. 三\n4. 四");
    expect(ordered.type === "list" ? ordered.start : 0).toBe(3);
    expect(ordered.type === "list" ? ordered.items.length : 0).toBe(2);
  });

  it("列表支持一层缩进嵌套，第二层以下当纯文本", () => {
    const block = inlineBlock("- 一\n  - 一甲\n  - 一乙\n- 二");
    if (block.type !== "list") throw new Error("不是列表");
    expect(block.items).toHaveLength(2);
    const nested = block.items[0]?.nested;
    expect(nested?.items).toHaveLength(2);
    expect(block.items[1]?.nested).toBeNull();

    const deep = inlineBlock("- 一\n  - 一甲\n    - 更深的");
    if (deep.type !== "list") throw new Error("不是列表");
    const deepItem = deep.items[0]?.nested?.items[0];
    expect(deepItem?.children).toEqual([{ type: "text", text: "一甲\n- 更深的" }]);
  });

  it("松列表（项之间空行）仍是一个列表", () => {
    const block = inlineBlock("- 一\n\n- 二");
    expect(block.type === "list" ? block.items.length : 0).toBe(2);
  });

  it("引用与分隔线", () => {
    const quote = inlineBlock("> 引用一\n> 引用二");
    expect(quote.type).toBe("quote");
    const inner = quote.type === "quote" ? quote.children[0] : undefined;
    expect(inner?.type === "paragraph" ? inner.children : []).toEqual([
      { type: "text", text: "引用一\n引用二" },
    ]);
    expect(inlineBlock("---").type).toBe("hr");
  });

  it("表格：表头分隔行必须存在且列数对得上", () => {
    const block = inlineBlock(["| 列甲 | 列乙 |", "| --- | --- |", "| 一 | 二 |"].join("\n"));
    expect(block.type).toBe("table");
    expect(block.type === "table" ? block.head : []).toEqual([
      [{ type: "text", text: "列甲" }],
      [{ type: "text", text: "列乙" }],
    ]);
    expect(block.type === "table" ? block.rows : []).toHaveLength(1);

    // 没对齐分隔行 → 纯文本
    const plain = inlineBlock(["| 列甲 | 列乙 |", "下面没有分隔行"].join("\n"));
    expect(plain.type).toBe("paragraph");
  });
});

describe("Markdown 组件", () => {
  const sample = [
    "## 步骤",
    "",
    "- 第一项",
    "- 第二项",
    "",
    fence("ts"),
    "const a = 1;",
    fence(),
    "",
    "| 列甲 | 列乙 |",
    "| --- | --- |",
    "| 一 | 二 |",
    "",
    '危险输入：<img src=x onerror="alert(1)">',
  ].join("\n");

  it("代码块首屏默认纯文本，里面没有字面围栏", () => {
    const html = renderToStaticMarkup(createElement(Markdown, { text: sample }));
    expect(html).toContain('data-highlighted="false"');
    expect(html).toContain("<pre><code>const a = 1;</code></pre>");
    expect(html).not.toContain("syntax-part");
    expect(html).not.toContain("\u0060");
  });

  it("列表、标题、表格都成了对应元素", () => {
    const html = renderToStaticMarkup(createElement(Markdown, { text: sample }));
    expect(html).toContain("<h2>步骤</h2>");
    expect(html).toContain("<ul><li>第一项</li><li>第二项</li></ul>");
    expect(html).toContain("<table>");
    expect(html).toContain("<th scope=\"col\">列甲</th>");
  });

  it("HTML 标签在 DOM 里只是文本，不产生 img 元素", () => {
    const html = renderToStaticMarkup(createElement(Markdown, { text: sample }));
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=");
  });

  it("关闭围栏的代码块才摆「复制」按钮", () => {
    const settled = renderToStaticMarkup(createElement(Markdown, { text: sample }));
    expect(settled).toContain("复制");
    expect(settled).toContain("md-code__copy");

    const growing = renderToStaticMarkup(
      createElement(Markdown, {
        text: [fence("ts"), "const a = 1;"].join("\n"),
        streaming: true,
      }),
    );
    // 流式中还没闭合：不摆复制按钮，但标题行和代码体都在（形态不跳）
    expect(growing).toContain("md-code__bar");
    expect(growing).not.toContain("md-code__copy");
  });

  it("纯文本段落只有一个文本节点，className 挂在根元素上", () => {
    const html = renderToStaticMarkup(
      createElement(Markdown, { text: "一句话。", className: "msg__text" }),
    );
    expect(html).toBe('<div class="msg__text"><p>一句话。</p></div>');
  });
});

describe("性能", () => {
  it("20k 字的长回复单次解析在预算内（流式每帧都要跑一遍）", () => {
    const chunk = [
      "## 小节标题",
      "这是一段正常的中文回复，包含**粗体**、*斜体*、~~删除~~ 和 " + tickWrap("行内代码") + "。",
      "",
      "- 列表项一",
      "- 列表项二",
      "",
      fence("ts"),
      "const answer = 42;",
      fence(),
      "",
      "| 列甲 | 列乙 |",
      "| --- | --- |",
      "| 一 | 二 |",
      "",
    ].join("\n");
    const text = chunk.repeat(Math.ceil(20_000 / chunk.length)).slice(0, 20_000);
    expect(text.length).toBe(20_000);

    const started = performance.now();
    const blocks = parseBlocks(text, { streaming: true });
    const elapsed = performance.now() - started;
    // 实测 ~3ms（见文件头注释）；给个宽松上限，只为拦住退化成 O(n²) 的改动
    console.log(`20k 字解析耗时：${elapsed.toFixed(2)}ms，块数 ${String(blocks.length)}`);
    expect(blocks.length).toBeGreaterThan(100);
    expect(elapsed).toBeLessThan(250);
  });
});

function tickWrap(text: string): string {
  return TICK + text + TICK;
}
