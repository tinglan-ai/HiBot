import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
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
});
