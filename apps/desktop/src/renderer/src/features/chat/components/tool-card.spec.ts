import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ToolCardView } from "./tool-card.js";

describe("工具卡状态", () => {
  it.each([
    ["running", "running"],
    ["ok", "success"],
    ["error", "failure"],
    ["denied", "pending"],
  ] as const)("%s 映射为稳定状态 %s", (status, expected) => {
    const html = renderToStaticMarkup(createElement(ToolCardView, {
      card: { toolName: "read_file", argsPreview: "", status },
    }));
    expect(html).toContain(`data-state="${expected}"`);
  });
});
