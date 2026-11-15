import { describe, expect, it } from "vitest";
import {
  PERSONA_SECTIONS,
  formatPersona,
  isPersonaDirty,
  parsePersona,
  personaDiff,
  type PersonaForm,
} from "./persona.js";

const form = (patch: Partial<PersonaForm> = {}): PersonaForm => ({
  who: "",
  style: "",
  how: "",
  avoid: "",
  ...patch,
});

/** 模拟界面里的一次"表单改完存回去"。 */
const roundTrip = (markdown: string): string => {
  const parsed = parsePersona(markdown);
  return formatPersona(parsed.form, parsed.extra);
};

const nonBlankLines = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

const standard = [
  "## 你是谁",
  "你是小林，一位跨境电商文案。",
  "",
  "## 你的风格",
  "- 说人话，不用「赋能」「闭环」这类词",
  "",
  "## 你怎么工作",
  "- 动笔前先问清楚目标平台和目标人群",
  "",
  "## 你不做什么",
  "- 不改价格（那是财务的事）",
].join("\n");

describe("parsePersona：拆四段", () => {
  it("空字符串拆出四个空栏，extra 也是空", () => {
    expect(parsePersona("")).toEqual({ form: form(), extra: "" });
  });

  it("纯空白同样按空人格处理", () => {
    const parsed = parsePersona("  \n\n\t\n");
    expect(parsed.form).toEqual(form());
    expect(parsed.extra).toBe("");
  });

  it("纯段落的老人格整段落进 who，不丢字", () => {
    const old = "你是我的日常助理。回消息先给结论，再补一两句理由，别铺垫。";
    const parsed = parsePersona(old);
    expect(parsed.form.who).toBe(old);
    expect(parsed.form.style).toBe("");
    expect(parsed.form.how).toBe("");
    expect(parsed.form.avoid).toBe("");
    expect(parsed.extra).toBe("");
  });

  it("四个标准标题各就各位", () => {
    const parsed = parsePersona(standard);
    expect(parsed.form.who).toBe("你是小林，一位跨境电商文案。");
    expect(parsed.form.style).toBe("- 说人话，不用「赋能」「闭环」这类词");
    expect(parsed.form.how).toBe("- 动笔前先问清楚目标平台和目标人群");
    expect(parsed.form.avoid).toBe("- 不改价格（那是财务的事）");
    expect(parsed.extra).toBe("");
  });

  it("标题顺序打乱也认得出，写回来顺序固定", () => {
    const shuffled = [
      "## 你不做什么",
      "- 不承诺交期",
      "",
      "## 你怎么工作",
      "- 一次给三个版本",
      "",
      "## 你是谁",
      "你是小林。",
      "",
      "## 你的风格",
      "- 短句优先",
    ].join("\n");
    const parsed = parsePersona(shuffled);
    expect(parsed.form.who).toBe("你是小林。");
    expect(parsed.form.style).toBe("- 短句优先");
    expect(parsed.form.how).toBe("- 一次给三个版本");
    expect(parsed.form.avoid).toBe("- 不承诺交期");
    expect(roundTrip(shuffled)).toBe(
      [
        "## 你是谁",
        "你是小林。",
        "",
        "## 你的风格",
        "- 短句优先",
        "",
        "## 你怎么工作",
        "- 一次给三个版本",
        "",
        "## 你不做什么",
        "- 不承诺交期",
      ].join("\n"),
    );
  });

  it("多余的标题连正文进 extra，四栏不受污染", () => {
    const doc = [
      "## 你是谁",
      "你是小林。",
      "",
      "## 备注",
      "客户是跨境电商，主要做亚马逊。",
      "",
      "## 你的风格",
      "- 短句优先",
    ].join("\n");
    const parsed = parsePersona(doc);
    expect(parsed.form.who).toBe("你是小林。");
    expect(parsed.form.style).toBe("- 短句优先");
    expect(parsed.extra).toBe("## 备注\n客户是跨境电商，主要做亚马逊。");
    expect(parsed.form.how).toBe("");
    expect(parsed.form.avoid).toBe("");
  });

  it("关键词宽匹配：说话风格 / 工作习惯 / 禁止事项 都认得", () => {
    const doc = [
      "## 说话风格",
      "- 短句",
      "",
      "## 工作习惯",
      "- 先问再写",
      "",
      "## 禁止事项",
      "- 不改价格",
    ].join("\n");
    const parsed = parsePersona(doc);
    expect(parsed.form.style).toBe("- 短句");
    expect(parsed.form.how).toBe("- 先问再写");
    expect(parsed.form.avoid).toBe("- 不改价格");
    expect(parsed.extra).toBe("");
  });

  it("标题同时命中多栏时边界类优先（工作边界 ≠ 怎么工作）", () => {
    const parsed = parsePersona("## 你的工作边界\n- 不碰财务数据");
    expect(parsed.form.avoid).toBe("- 不碰财务数据");
    expect(parsed.form.how).toBe("");
  });

  it("同一栏出现两次按顺序合并", () => {
    const doc = "## 你是谁\n你是小林。\n\n## 你的风格\n- 短句\n\n## 你是谁\n你只做文案。";
    const parsed = parsePersona(doc);
    expect(parsed.form.who).toBe("你是小林。\n\n你只做文案。");
    expect(parsed.form.style).toBe("- 短句");
  });

  it("全角标点与中文标点原样保留", () => {
    const doc =
      "## 你是谁\n你是小林（文案）：负责「商品描述」；不做报价。\n\n## 你不做什么\n- 不改价格，不承诺交期——那是财务与运营的事。";
    const parsed = parsePersona(doc);
    expect(parsed.form.who).toBe("你是小林（文案）：负责「商品描述」；不做报价。");
    expect(parsed.form.avoid).toBe("- 不改价格，不承诺交期——那是财务与运营的事。");
    expect(roundTrip(doc)).toBe(doc);
  });

  it("代码块里的 ## 标题不当标题切", () => {
    const doc = [
      "## 你怎么工作",
      "- 照着这个模板写：",
      "```md",
      "## 你的风格",
      "- 短句",
      "```",
      "- 写完回一句改了什么。",
    ].join("\n");
    const parsed = parsePersona(doc);
    expect(parsed.form.style).toBe("");
    expect(parsed.form.how).toContain("## 你的风格");
    expect(parsed.form.how).toContain("写完回一句改了什么。");
    expect(roundTrip(doc)).toBe(doc);
  });

  it("文档 §2 的模板人格：开头那段进 who，三个标题各归各位，写回来一字不差", () => {
    const doc = [
      "你是小林，一位跨境电商文案。你为公司的商品写描述、社媒文案和客户邮件。",
      "",
      "## 你的风格",
      "- 说人话，不用“赋能”“闭环”“抓手”这类词",
      "- 中文为主，需要时给英文版本",
      "- 短句优先，一段不超过 3 行",
      "",
      "## 你怎么工作",
      "- 写之前先问清楚：目标平台（亚马逊/独立站/小红书）、目标人群、语气（专业/活泼/高端）",
      "- 一次给 3 个版本，不要只给一个",
      "- 涉及具体参数（尺寸、材质）时，如果用户没说，标注 [待确认]，不要编",
      "",
      "## 你不做什么",
      "- 不改价格（那是财务的事）",
      "- 不承诺交期（问运营）",
    ].join("\n");
    const parsed = parsePersona(doc);
    expect(parsed.form.who).toBe("你是小林，一位跨境电商文案。你为公司的商品写描述、社媒文案和客户邮件。");
    expect(parsed.form.style.split("\n")).toHaveLength(3);
    expect(parsed.form.how.split("\n")).toHaveLength(3);
    expect(parsed.form.avoid.split("\n")).toHaveLength(2);
    expect(parsed.extra).toBe("");
    // 开头那段在原文里没有标题，写回来会补上"## 你是谁"——这是唯一的改动，正文一个字没动
    expect(roundTrip(doc)).toBe(`## 你是谁\n${doc}`);
    expect(roundTrip(roundTrip(doc))).toBe(roundTrip(doc));
  });

  it("围栏没闭合时不吞掉后面的标题（否则整篇人格会塌进一栏）", () => {
    const broken = "## 你是谁\n你是小林。\n\n## 你怎么工作\n- 跑命令：\n```\nnpm test\n";
    const parsed = parsePersona(broken);
    expect(parsed.form.who).toBe("你是小林。");
    expect(parsed.form.how).toContain("npm test");
    expect(parsed.form.how).not.toContain("## 你是谁");
    const once = roundTrip(broken);
    expect(roundTrip(once)).toBe(once);
  });
});

describe("formatPersona：写回 Markdown", () => {
  it("空栏不写空标题，四栏全空写出空串", () => {
    expect(formatPersona(form())).toBe("");
    expect(formatPersona(form({ who: "   " }))).toBe("");
    expect(formatPersona(form({ who: "你是小林。", style: "  " }))).toBe("## 你是谁\n你是小林。");
  });

  it("按固定顺序写出四个二级标题，栏与栏之间空一行", () => {
    const text = formatPersona(form({ who: "你是小林。", style: "- 短句", how: "- 先问", avoid: "- 不改价" }));
    expect(text).toBe(
      "## 你是谁\n你是小林。\n\n## 你的风格\n- 短句\n\n## 你怎么工作\n- 先问\n\n## 你不做什么\n- 不改价",
    );
    expect(text.endsWith("\n")).toBe(false);
  });

  it("extra 原样贴在最后，标题与正文都不动", () => {
    const text = formatPersona(form({ who: "你是小林。" }), "### 备注\n客户是跨境电商。");
    expect(text).toBe("## 你是谁\n你是小林。\n\n### 备注\n客户是跨境电商。");
  });

  it("PERSONA_SECTIONS 的四栏顺序与表单从上到下一致", () => {
    expect(PERSONA_SECTIONS.map((section) => section.key)).toEqual(["who", "style", "how", "avoid"]);
    for (const section of PERSONA_SECTIONS) {
      expect(section.label).not.toBe("");
      expect(section.heading).not.toBe("");
    }
  });
});

describe("往返性质", () => {
  const cases: ReadonlyArray<{ name: string; markdown: string }> = [
    { name: "空", markdown: "" },
    { name: "纯段落", markdown: "你是小林，写文案的。" },
    { name: "标准四段", markdown: standard },
    { name: "带 emoji", markdown: "## 你是谁\n你是小林 ✍️，写文案的 👋。\n\n## 你的风格\n- 短句 🚀" },
    { name: "带代码块", markdown: "## 你怎么工作\n```bash\n# 先备份\ncp a b\n```\n- 跑完说一声。" },
    { name: "多余标题", markdown: "## 你是谁\n你是小林。\n\n## 备注\n做亚马逊。\n\n## 你的风格\n- 短句" },
    { name: "纯标题没正文", markdown: "## 你是谁\n## 你的风格\n## 备注" },
    { name: "CRLF", markdown: "## 你是谁\r\n你是小林。\r\n\r\n## 你的风格\r\n- 短句\r\n" },
    { name: "深层标题", markdown: "### 你是谁\n你是小林。\n#### 你不做什么\n- 不改价" },
  ];

  for (const item of cases) {
    it(`${item.name}：拆→写→再拆，四栏与 extra 都不变`, () => {
      const once = parsePersona(item.markdown);
      const text = formatPersona(once.form, once.extra);
      const twice = parsePersona(text);
      expect(twice.form).toEqual(once.form);
      expect(twice.extra).toBe(once.extra);
      expect(formatPersona(twice.form, twice.extra)).toBe(text);
    });
  }

  it("正文里的每一行都还在（不丢字）", () => {
    const doc = [
      "## 你是谁",
      "你是小林。",
      "第二行也算你是谁的一部分。",
      "",
      "## 备注",
      "客户做亚马逊。",
      "",
      "## 你的风格",
      "- 短句",
    ].join("\n");
    const out = nonBlankLines(roundTrip(doc));
    for (const line of nonBlankLines(doc)) {
      expect(out).toContain(line);
    }
  });
});

describe("personaDiff：看看改了什么", () => {
  it("没改动时全是 same", () => {
    const diff = personaDiff(standard, standard);
    expect(diff.every((line) => line.kind === "same")).toBe(true);
    expect(diff.map((line) => line.text)).toEqual(nonBlankLines(standard));
  });

  it("空行与行尾空白不算改动", () => {
    const noisy = `${standard.replace("\n", "   \n")}\n\n\n`;
    const diff = personaDiff(standard, noisy);
    expect(diff.some((line) => line.kind !== "same")).toBe(false);
  });

  it("新增一行只出 add", () => {
    const after = standard.replace("- 不改价格（那是财务的事）", "- 不改价格（那是财务的事）\n- 不承诺交期");
    const diff = personaDiff(standard, after);
    expect(diff.filter((line) => line.kind === "add")).toEqual([{ kind: "add", text: "- 不承诺交期" }]);
    expect(diff.some((line) => line.kind === "del")).toBe(false);
  });

  it("删掉一行只出 del", () => {
    const after = standard.replace("\n- 不改价格（那是财务的事）", "");
    const diff = personaDiff(standard, after);
    expect(diff.filter((line) => line.kind === "del")).toEqual([
      { kind: "del", text: "- 不改价格（那是财务的事）" },
    ]);
    expect(diff.some((line) => line.kind === "add")).toBe(false);
  });

  it("改一行出 del + add，其余仍是 same", () => {
    const after = standard.replace("- 动笔前先问清楚目标平台和目标人群", "- 动笔前先问清楚目标平台、人群和语气");
    const diff = personaDiff(standard, after);
    expect(diff.filter((line) => line.kind !== "same")).toEqual([
      { kind: "del", text: "- 动笔前先问清楚目标平台和目标人群" },
      { kind: "add", text: "- 动笔前先问清楚目标平台、人群和语气" },
    ]);
    // 8 行里改掉 1 行，剩下 7 行都该是 same
    expect(diff.filter((line) => line.kind === "same")).toHaveLength(7);
  });

  it("两侧都空时 diff 为空", () => {
    expect(personaDiff("", "")).toEqual([]);
    expect(personaDiff("\n\n", "   ")).toEqual([]);
  });
});

describe("isPersonaDirty：脏不脏", () => {
  it("只多了行尾空格和空行不算脏", () => {
    const noisy = `${standard.replace("\n", "   \n")}\n\n\n`;
    expect(isPersonaDirty(standard, noisy)).toBe(false);
    expect(isPersonaDirty(noisy, standard)).toBe(false);
  });

  it("CRLF 与 LF 不算脏", () => {
    expect(isPersonaDirty(standard, standard.replace(/\n/g, "\r\n"))).toBe(false);
  });

  it("真的改了字就算脏", () => {
    expect(isPersonaDirty(standard, standard.replace("说人话", "说人话，尽量短"))).toBe(true);
    expect(isPersonaDirty(standard, `${standard}\n- 不承诺交期`)).toBe(true);
    expect(isPersonaDirty(standard, standard.replace("\n- 不改价格（那是财务的事）", ""))).toBe(true);
  });

  it("行首缩进变了算脏（缩进影响列表和代码块的意思）", () => {
    expect(isPersonaDirty("- 短句", "  - 短句")).toBe(true);
  });
});
