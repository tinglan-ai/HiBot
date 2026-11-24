import { describe, expect, it } from "vitest";
import { parsePersona } from "../../lib/persona.js";
import { AVATAR_PRESETS } from "./avatar/presets.js";
import { BOT_PRESETS, PRESET_PERSONAS } from "./presets.js";

/** 名字上限跟着表单走：bot-form-modal 的 maxLength={40}，宿主 CreateAgentInput 也是 40 */
const NAME_LIMIT = 40;
/** 人格上限：一段人格再长，用户在「原始 Markdown」里就得滚着改，模板的意义就没了 */
const PERSONA_LIMIT = 400;

describe("人设模板", () => {
  it("六个模板，id、名字、标签都不重复", () => {
    expect(BOT_PRESETS).toHaveLength(6);

    const ids = BOT_PRESETS.map((preset) => preset.id);
    expect(new Set(ids).size).toBe(ids.length);
    // id 会拼进 testid（bot-preset-<id>）：大写和下划线在 CSS 选择器里不好写
    for (const id of ids) expect(id).toMatch(/^[a-z][a-z0-9-]*$/);

    // 六只同名同标签的同事，在左栏和向导里都分不清点的是哪一个
    expect(new Set(BOT_PRESETS.map((preset) => preset.name)).size).toBe(6);
    expect(new Set(BOT_PRESETS.map((preset) => preset.label)).size).toBe(6);
  });

  it("名字非空且不超过 40 字，简介是一行", () => {
    for (const preset of BOT_PRESETS) {
      expect(preset.name).toBe(preset.name.trim());
      expect(preset.name.length).toBeGreaterThan(0);
      expect(preset.name.length).toBeLessThanOrEqual(NAME_LIMIT);
      // 卡片一行大约放 9 个 11px 汉字：再长就折行，最后一行只剩一个字，看着像没写完
      expect(preset.intro).toBe(preset.intro.trim());
      expect(preset.intro.length).toBeGreaterThan(6);
      expect(preset.intro.length).toBeLessThanOrEqual(10);
      expect(preset.intro).not.toContain("\n");
    }
  });

  it("人格非空、≤400 字，并且用第二人称写", () => {
    for (const preset of BOT_PRESETS) {
      expect(preset.persona).toBe(preset.persona.trim());
      // 太短的人格（"专业高效"）等于没写，这是这个功能存在的前提
      expect(preset.persona.length).toBeGreaterThan(150);
      expect(preset.persona.length).toBeLessThanOrEqual(PERSONA_LIMIT);
      // 人格是写给模型看它自己的：写成第三人称，它会在对话里自称「该助手」
      expect(preset.persona.startsWith("你")).toBe(true);
    }
  });

  it("人格在三视图里分得开：四段都有内容，多余的段落为空", () => {
    for (const preset of BOT_PRESETS) {
      const { form, extra } = parsePersona(preset.persona);
      expect(form.who, preset.id).not.toBe("");
      expect(form.how, preset.id).not.toBe("");
      expect(form.avoid, preset.id).not.toBe("");
      // 认不出来的标题会整块进 extra：那说明模板写成了人格编辑器读不懂的格式
      expect(extra, preset.id).toBe("");
    }
  });

  it("头像 id 必须在 avatar/presets.tsx 的预设里，且六个各不相同", () => {
    const known = new Set(AVATAR_PRESETS.map((avatar) => avatar.id));
    for (const preset of BOT_PRESETS) {
      expect(known.has(preset.avatar), `${preset.id} 的头像 ${preset.avatar} 不在 AVATAR_PRESETS 里`).toBe(true);
    }
    // 六张卡用六个不同头像：同一张脸重复六次，卡片就只剩文字能分了
    expect(new Set(BOT_PRESETS.map((preset) => preset.avatar)).size).toBe(BOT_PRESETS.length);
  });

  it("只换人格那一排与模板同源", () => {
    expect(PRESET_PERSONAS).toHaveLength(BOT_PRESETS.length);
    expect(PRESET_PERSONAS.map((template) => template.text)).toEqual(
      BOT_PRESETS.map((preset) => preset.persona),
    );
    /*
     * 下面两条是跨文件的契约，不是本地偏好：
     * - 向导按 onboarding-persona-<label> 定位按钮，改 label 会静默让 e2e/onboarding.spec.ts 变红；
     * - 那条用例还断言点「技术」之后人格里出现「技术搭档」。
     */
    expect(PRESET_PERSONAS.map((template) => template.label)).toContain("技术");
    expect(BOT_PRESETS.find((preset) => preset.label === "技术")?.persona).toContain("技术搭档");
  });
});
