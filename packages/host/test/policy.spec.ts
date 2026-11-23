import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentPolicy } from "@hibot/protocol";
import { readPolicy, tighterBudget } from "../src/policy.js";
import { auth, makeHost } from "./helpers.js";

/**
 * 公司策略（M4）。
 *
 * 要守的三条：
 * 1. 没有策略文件时一切照旧（个人用户的常态）；
 * 2. **策略文件坏了不能当成"没有策略"**——那等于公司的禁令因为一个逗号写错就失效；
 * 3. 禁用的工具既不出现在工具表里，硬调也过不去。
 */

function withPolicyFile(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "hibot-policy-"));
  writeFileSync(join(dir, "policy.json"), body, "utf8");
  return dir;
}

describe("readPolicy", () => {
  it("没有文件 = 不限制（个人版看到的就是这个）", () => {
    const dir = mkdtempSync(join(tmpdir(), "hibot-policy-none-"));
    const policy = readPolicy(dir);
    expect(policy.locked).toBe(false);
    expect(policy.disabledTools).toEqual([]);
    expect(policy.tierCeiling).toBeNull();
    expect(policy.error).toBeNull();
  });

  it("坏 JSON 锁成只读，并把原因带出来——不装成没策略", () => {
    const dir = withPolicyFile("{ 这不是 JSON");
    const policy = readPolicy(dir);
    expect(policy.locked).toBe(true);
    expect(policy.tierCeiling).toBe("readonly");
    expect(policy.error).toContain("不是合法 JSON");
  });

  it("字段类型不对也锁成只读", () => {
    const dir = withPolicyFile(JSON.stringify({ disabledTools: "run_command" }));
    const policy = readPolicy(dir);
    expect(policy.locked).toBe(true);
    expect(policy.tierCeiling).toBe("readonly");
    expect(policy.error).toContain("格式不对");
  });

  it("正常文件原样读出来", () => {
    const dir = withPolicyFile(
      JSON.stringify({
        disabledTools: ["run_command"],
        modelAllowlist: ["company-model"],
        tierCeiling: "workspace",
      }),
    );
    const policy = readPolicy(dir);
    expect(policy.locked).toBe(true);
    expect(policy.disabledTools).toEqual(["run_command"]);
    expect(policy.tierCeiling).toBe("workspace");
    expect(policy.error).toBeNull();
  });
});

describe("策略生效", () => {
  it("GET /v1/policy 让界面知道哪些设置被锁了", async () => {
    const dir = withPolicyFile(JSON.stringify({ disabledTools: ["run_command"], tierCeiling: "workspace" }));
    const host = makeHost({ dataDir: dir });
    const res = await host.app.request("/v1/policy", { headers: auth });
    expect(res.status).toBe(200);
    const policy = (await res.json()) as AgentPolicy;
    expect(policy.disabledTools).toContain("run_command");
    expect(policy.tierCeiling).toBe("workspace");
  });

  it("没有令牌读不到策略（它告诉我这台机器被怎么管着）", async () => {
    const dir = withPolicyFile(JSON.stringify({ disabledTools: [] }));
    const host = makeHost({ dataDir: dir });
    const res = await host.app.request("/v1/policy");
    expect(res.status).toBe(401);
  });

  it("只写关心的那一项也能用：没写的按「不限制」", () => {
    // IT 下发时通常只说一件事（"不许跑命令"），不该逼他把每一项都写全
    const dir = withPolicyFile(JSON.stringify({ disabledTools: ["run_command"] }));
    const policy = readPolicy(dir);
    expect(policy.locked).toBe(true);
    expect(policy.disabledTools).toEqual(["run_command"]);
    expect(policy.modelAllowlist).toEqual([]);
    expect(policy.budgetCap).toBeNull();
    expect(policy.tierCeiling).toBeNull();
    expect(policy.error).toBeNull();
  });
});

describe("预算策略取更严", () => {
  const user = { limits: { dailyTokens: 200_000, dailyUsd: null, taskTokens: 50_000 }, action: "block" as const };

  it("没有策略就原样返回", () => {
    expect(tighterBudget(user, null)).toEqual(user);
  });

  it("用户自己设的更松时，按公司的来", () => {
    const merged = tighterBudget(user, { dailyTokens: 100_000, dailyUsd: 2, taskTokens: 50_000 });
    expect(merged.limits.dailyTokens).toBe(100_000);
    expect(merged.limits.dailyUsd).toBe(2);
    // 两个一样严时保持不变
    expect(merged.limits.taskTokens).toBe(50_000);
  });

  it("用户自己设的更严时，用户说了算（策略只能收紧不能放宽）", () => {
    const merged = tighterBudget(user, { dailyTokens: 1_000_000, dailyUsd: null, taskTokens: null });
    expect(merged.limits.dailyTokens).toBe(200_000);
  });

  it("两边都没设的那一维仍然是不限", () => {
    const merged = tighterBudget(user, { dailyTokens: null, dailyUsd: null, taskTokens: null });
    expect(merged.limits.dailyUsd).toBeNull();
  });
});

