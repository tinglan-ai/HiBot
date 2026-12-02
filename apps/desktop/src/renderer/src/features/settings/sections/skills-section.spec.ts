import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SkillDetail, SkillSummary } from "@hibot/protocol";
import { describe, expect, it, vi } from "vitest";
import type { HibotClient } from "../../../lib/client.js";
import { SettingsPanel } from "../components/settings-panel.js";
import { INVALID_REASON_LABEL, SkillsSection, formatBytes } from "./skills-section.js";

const client = {} as unknown as HibotClient;

describe("技能设置区", () => {
  it("设置导航提供技能入口，但默认区不挂载技能清单", () => {
    const html = renderToStaticMarkup(createElement(SettingsPanel, {
      client,
      motion: "system",
      onMotionChange: () => undefined,
      onClose: () => undefined,
      onSaved: () => undefined,
    }));
    expect(html).toContain('data-testid="settings-nav-skills"');
    expect(html).not.toContain('data-testid="settings-skills"');
  });

  it("提供无效原因中文映射和正文字节格式", () => {
    expect(Object.values(INVALID_REASON_LABEL)).toEqual([
      "缺少 SKILL.md", "缺少 frontmatter", "frontmatter 格式错误", "缺少 name",
      "name 与技能 id 不匹配", "正文为空", "正文超过大小限制",
    ]);
    expect(formatBytes(120)).toBe("120 B");
    expect(formatBytes(1536)).toBe("1.5 KiB");
  });

  it("技能分区初始为无数据加载态，不伪装为空列表", () => {
    const html = renderToStaticMarkup(createElement(SkillsSection, { client, agentId: "agent-1" }));
    expect(html).toContain('data-testid="settings-skills"');
    expect(html).toContain('data-testid="settings-skills-loading"');
    expect(html).not.toContain("还没有技能");
  });

  it("乱序输入的技能列表按 id 升序输出", async () => {
    const unsorted: SkillSummary[] = [
      { id: "zeta", name: "Zeta", description: "后", tags: [], tools: [], bodyBytes: 12, valid: true, enabled: false },
      { id: "alpha", name: "Alpha", description: "前", tags: [], tools: [], bodyBytes: 10, valid: true, enabled: true },
      { id: "mid", name: "Mid", description: "中", tags: [], tools: [], bodyBytes: 11, valid: true, enabled: false },
    ];
    const html = await renderLoadedSkillsSection(unsorted);
    const ids = Array.from(html.matchAll(/data-skill-id="([^"]+)"/g), (match) => match[1]);
    expect(ids).toEqual(["alpha", "mid", "zeta"]);
  });

  it("正文 6 个中文字符按 UTF-8 3 字节显示为 18 字节", async () => {
    const body = "你好世界测试";
    const bodyBytes = new TextEncoder().encode(body).length;
    expect(bodyBytes).toBe(18);
    expect(formatBytes(bodyBytes)).toBe("18 B");

    const skill: SkillSummary = {
      id: "zh-skill",
      name: "中文技能",
      description: "六字正文",
      tags: [],
      tools: [],
      bodyBytes,
      valid: true,
      enabled: true,
    };
    const detail: SkillDetail = {
      ...skill,
      body,
      references: [],
      path: "/tmp/zh-skill/SKILL.md",
    };
    const html = await renderLoadedSkillsSection([skill], detail);
    expect(html).toContain("zh-skill · 18 B · 0 个工具");
    expect(html).toContain("<dt>正文</dt><dd>18 B</dd>");
  });
});

async function renderLoadedSkillsSection(skills: SkillSummary[], detail?: SkillDetail): Promise<string> {
  const states: unknown[] = [];
  const effects: Array<() => void> = [];
  let cursor = 0;

  vi.resetModules();
  vi.doMock("react", async (importOriginal) => {
    const actual = await importOriginal<typeof import("react")>();
    return {
      ...actual,
      useState: <T>(initial: T | (() => T)) => {
        const index = cursor++;
        if (!(index in states)) {
          states[index] = typeof initial === "function" ? (initial as () => T)() : initial;
        }
        const setState = (next: T | ((prev: T) => T)) => {
          states[index] = typeof next === "function" ? (next as (prev: T) => T)(states[index] as T) : next;
        };
        return [states[index], setState];
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
      useMemo: <T>(fn: () => T) => fn(),
      useRef: <T>(initial: T) => ({ current: initial }),
      useEffect: (fn: () => void) => {
        effects.push(fn);
      },
    };
  });

  try {
    const { SkillsSection: LoadedSkillsSection } = await import("./skills-section.js");
    const mockClient = {
      listSkills: async () => skills,
      getSkill: async (id: string) => detail ?? {
        ...(skills.find((item) => item.id === id) ?? skills[0]),
        body: "",
        references: [],
        path: `/tmp/${id}/SKILL.md`,
      },
    } as unknown as HibotClient;

    const runPass = () => {
      cursor = 0;
      effects.length = 0;
      return LoadedSkillsSection({ client: mockClient, agentId: "agent-1" });
    };

    runPass();
    for (const effect of effects) effect();
    await new Promise((resolve) => setTimeout(resolve, 0));

    runPass();
    for (const effect of effects) effect();
    await new Promise((resolve) => setTimeout(resolve, 0));

    return renderToStaticMarkup(runPass());
  } finally {
    vi.doUnmock("react");
    vi.resetModules();
  }
}
