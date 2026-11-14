import { describe, expect, it } from "vitest";
import {
  BOT_EMOJIS,
  BOT_TIER_OPTIONS,
  DEFAULT_BOT_TIER,
  PERSONA_TEMPLATES,
  personaSummary,
  validateBotForm,
  type BotFormValues,
} from "./agents.js";

const form = (patch: Partial<BotFormValues> = {}): BotFormValues => ({
  name: "小助",
  emoji: BOT_EMOJIS[0],
  persona: "",
  tier: DEFAULT_BOT_TIER,
  ...patch,
});

describe("Bot 表单校验", () => {
  it("名字裁掉首尾空格后进载荷，人格留空就不带这个键", () => {
    const result = validateBotForm(form({ name: "  小助  ", persona: "  " }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload).toEqual({ name: "小助", emoji: "🤖", tier: "workspace" });
    expect("persona" in result.payload).toBe(false);
  });

  it("名字为空时报错", () => {
    const result = validateBotForm(form({ name: "   " }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.name).toBe("名字不能为空");
  });

  it("名字超过 40 个字时报错（与宿主的 max(40) 对齐）", () => {
    expect(validateBotForm(form({ name: "字".repeat(40) })).ok).toBe(true);
    const result = validateBotForm(form({ name: "字".repeat(41) }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.name).toContain("40");
  });

  it("人格带上时裁掉首尾空格", () => {
    const result = validateBotForm(form({ persona: "  先给结论  " }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.persona).toBe("先给结论");
  });

  it("档位按选的发，新建默认给中间那档", () => {
    expect(DEFAULT_BOT_TIER).toBe("workspace");

    const fallback = validateBotForm(form());
    expect(fallback.ok).toBe(true);
    if (!fallback.ok) return;
    expect(fallback.payload.tier).toBe("workspace");

    // 选了宽的不能悄悄降级：那是用户对这个 Bot 的授权决定
    const wide = validateBotForm(form({ tier: "full" }));
    expect(wide.ok).toBe(true);
    if (!wide.ok) return;
    expect(wide.payload.tier).toBe("full");
  });

  it("名字不合法时错的是名字，不再返回载荷", () => {
    const result = validateBotForm(form({ name: "", tier: "readonly" }));
    expect(result.ok).toBe(false);
    expect("payload" in result).toBe(false);
  });
});

describe("权限档位", () => {
  it("三档按从严到宽排，每档都有人话", () => {
    expect(BOT_TIER_OPTIONS.map((o) => o.value)).toEqual(["readonly", "workspace", "full"]);
    for (const option of BOT_TIER_OPTIONS) {
      expect(option.label).not.toBe("");
      expect(option.hint.length).toBeGreaterThan(8);
    }
  });
});

describe("人格历史摘要", () => {
  it("超过 40 字截断并加省略号", () => {
    const long = "字".repeat(60);
    const summary = personaSummary(long);
    expect(summary).toBe(`${"字".repeat(40)}…`);
  });

  it("短文本原样返回，首尾空格裁掉", () => {
    expect(personaSummary("  先给结论  ")).toBe("先给结论");
    expect(personaSummary("字".repeat(40))).toBe("字".repeat(40));
  });

  it("空人格给一句占位，而不是空白行", () => {
    expect(personaSummary("   ")).toContain("空人格");
  });
});

describe("人格模板", () => {
  it("四个模板，文字都在 60–120 字之间", () => {
    expect(PERSONA_TEMPLATES).toHaveLength(4);
    for (const t of PERSONA_TEMPLATES) {
      expect(t.text.length).toBeGreaterThanOrEqual(60);
      expect(t.text.length).toBeLessThanOrEqual(120);
    }
  });
});
