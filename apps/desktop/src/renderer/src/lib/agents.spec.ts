import { describe, expect, it } from "vitest";
import { BOT_EMOJIS, PERSONA_TEMPLATES, validateBotForm } from "./agents.js";

const form = (patch: Partial<{ name: string; emoji: string; persona: string }> = {}) => ({
  name: "小助",
  emoji: BOT_EMOJIS[0],
  persona: "",
  ...patch,
});

describe("新建 Bot 表单校验", () => {
  it("名字裁掉首尾空格后进载荷，人格留空就不带这个键", () => {
    const result = validateBotForm(form({ name: "  小助  ", persona: "  " }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload).toEqual({ name: "小助", emoji: "🤖" });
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
