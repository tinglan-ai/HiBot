import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AgentPolicy } from "@hibot/protocol";
import { PolicySectionView, type PolicyLoad } from "./policy-section.js";

/**
 * 「公司策略」区的四态，以及这个区最容易撒的两个谎：
 * 1) 读失败画成"没有策略"——用户会以为公司根本没限制他；
 * 2) 没有策略画成警告——用户会把账号里一个正常的普通设置当成出了事。
 *
 * 环境没有 DOM（与 memory-panel.spec.ts / feedback.spec.ts 同一条路），
 * 所以用 renderToStaticMarkup 拿 HTML 断言结构；取数在 PolicySection 那一层，
 * 视图是纯 props，四态才验得动。
 */

const noop = (): void => undefined;

/** 一份完整的策略。默认是"有策略但什么都没锁"：边界值最容易被写成"什么都没有" */
function policy(overrides: Partial<AgentPolicy> = {}): AgentPolicy {
  return {
    locked: true,
    disabledTools: [],
    modelAllowlist: [],
    budgetCap: null,
    tierCeiling: null,
    error: null,
    ...overrides,
  };
}

function render(load: PolicyLoad): string {
  return renderToStaticMarkup(createElement(PolicySectionView, { load, onRetry: noop }));
}

/** HTML 里某个 testid 出现几次 */
function count(html: string, testId: string): number {
  return (html.match(new RegExp(`data-testid="${testId}"`, "g")) ?? []).length;
}

describe("PolicySectionView 的四种状态", () => {
  it("没有策略：一句安静的话，不是警告", () => {
    const html = render({ kind: "ready", policy: policy({ locked: false }) });
    expect(count(html, "policy-empty")).toBe(1);
    expect(html).toContain("这台机器上没有公司策略，所有设置都由你自己决定");
    expect(count(html, "policy-locked")).toBe(0);
    // 个人版是常态，不该长成"出事了"：role=alert 每次开面板都会吓人一次
    expect(html).not.toContain('role="alert"');
  });

  it("还在读：只画骨架，不先画空态也不先画错误", () => {
    const html = render({ kind: "loading" });
    expect(count(html, "policy-skeleton")).toBe(1);
    expect(count(html, "policy-empty")).toBe(0);
    expect(count(html, "policy-error")).toBe(0);
  });

  it("读失败：说没读到 + 原因 + 重试，一个字都不许提「没有策略」", () => {
    const html = render({ kind: "error", detail: "HTTP 500：策略读不出来" });
    expect(count(html, "policy-error")).toBe(1);
    expect(count(html, "policy-retry")).toBe(1);
    expect(html).toContain("没能读到公司策略");
    expect(html).toContain("HTTP 500：策略读不出来");
    // 失败装成空的，就是这个区最坏的 bug：用户以为公司的限制全没了
    expect(count(html, "policy-empty")).toBe(0);
    expect(html).not.toContain("没有公司策略");
    expect(html).not.toContain("所有设置都由你自己决定");
  });

  it("有策略：四项都列出来，每项带一句「为什么它在这儿」", () => {
    const html = render({
      kind: "ready",
      policy: policy({
        disabledTools: ["run_command", "invoke_ui_element"],
        modelAllowlist: ["deepseek-v3.2", "公司网关/gpt-4o"],
        budgetCap: { dailyTokens: 5_000_000, dailyUsd: 5, taskTokens: 200_000 },
        tierCeiling: "workspace",
      }),
    });

    expect(count(html, "policy-locked")).toBe(1);
    expect(html).toContain("这台机器的部分设置由管理员锁定");
    for (const testId of ["policy-disabled-tools", "policy-model-allowlist", "policy-budget", "policy-tier"]) {
      expect(count(html, testId)).toBe(1);
    }

    // 工具名翻成人话、模型名原样、档位给中文、预算按 token/金额分开写
    expect(html).toContain("运行命令、点控件");
    expect(html).toContain("deepseek-v3.2、公司网关/gpt-4o");
    expect(html).toContain("每天 5,000,000 tokens");
    expect(html).toContain("每天 $5");
    expect(html).toContain("单个任务 200,000 tokens");
    expect(html).toContain("工作区");

    // 每项旁边那句"为什么"必须在：只说被禁了什么，用户只能去问 IT
    expect(html).toContain("这些工具不会出现在这个同事能用的名单里");
    expect(html).toContain("名单外的模型，宿主会直接拒绝");
    expect(html).toContain("和你自己设的上限取更严的那个");
    expect(html).toContain("每个同事的档位只能比它更严，不能更松");
    expect(count(html, "policy-empty")).toBe(0);
  });

  it("预算只设了一部分：null 的那几项一个字都不出现（不写成 0）", () => {
    const html = render({
      kind: "ready",
      policy: policy({ budgetCap: { dailyTokens: 5_000_000, dailyUsd: null, taskTokens: null } }),
    });
    expect(html).toContain("每天 5,000,000 tokens");
    // 没设金额就把金额那一项藏掉：写 "$0" 等于说"免费"，用户会以为自己还有额度
    expect(html).not.toContain("$");
    expect(html).not.toContain("单个任务");
  });

  it("预算三项全 null：说「不限制」，而不是画一条 0", () => {
    const html = render({
      kind: "ready",
      policy: policy({ budgetCap: { dailyTokens: null, dailyUsd: null, taskTokens: null } }),
    });
    expect(count(html, "policy-budget")).toBe(1);
    expect(html).toContain("不限制");
    expect(html).not.toContain("每天");
  });

  it("工具名翻人话：登记过的给中文，没登记的原样显示", () => {
    const html = render({
      kind: "ready",
      policy: policy({ disabledTools: ["run_command", "my_plugin_tool"] }),
    });
    expect(html).toContain("运行命令");
    // 没登记的走原样：兜底词「调用工具」会让一排禁用项全变成同一句话
    expect(html).toContain("my_plugin_tool");
    expect(html).toContain("运行命令、my_plugin_tool");
    expect(html).not.toContain("调用工具");
  });

  it("策略文件读不出来：把原因说出来，并显示宿主已经锁成只读", () => {
    const html = render({
      kind: "ready",
      policy: policy({
        tierCeiling: "readonly",
        error: "策略文件不是合法 JSON（C:/hibot/policy.json）：Unexpected token",
      }),
    });
    expect(count(html, "policy-file-error")).toBe(1);
    expect(html).toContain("不是合法 JSON");
    expect(html).toContain("只读");
  });
});

describe("PolicySectionView 的外壳", () => {
  it("是一个带标题的分区，标题与 aria-labelledby 对得上", () => {
    const html = render({ kind: "ready", policy: policy({ locked: false }) });
    expect(count(html, "policy-section")).toBe(1);
    expect(html).toContain('aria-labelledby="policy-title"');
    expect(html).toContain('id="policy-title"');
    expect(html).toContain("公司策略");
  });
});
