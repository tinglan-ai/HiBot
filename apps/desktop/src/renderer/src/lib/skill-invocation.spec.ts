import { describe, expect, it } from "vitest";
import {
  applySkillInvocation,
  matchSkillTargets,
  skillInvocationQueryAt,
} from "./skill-invocation.js";

const skills = [
  { id: "alpha", name: "Alpha", description: "First skill" },
  { id: "another", name: "Another", description: "Second skill" },
  { id: "beta", name: "Beta", description: "Third skill" },
] as const;

describe("技能斜杠候选", () => {
  it("只在输入开头且光标位于末尾时返回斜杠前缀", () => {
    expect(skillInvocationQueryAt("/", 1)).toEqual({ query: "", end: 1 });
    expect(skillInvocationQueryAt("/alp", 4)).toEqual({ query: "alp", end: 4 });
    expect(skillInvocationQueryAt("问 /alp", 6)).toBeNull();
    expect(skillInvocationQueryAt("/usr/bin", 8)).toBeNull();
    expect(skillInvocationQueryAt("/alp 后续", 4)).toBeNull();
  });

  it("按 id 前缀筛选技能候选", () => {
    expect(matchSkillTargets(skills, "an").map((skill) => skill.id)).toEqual(["another"]);
    expect(matchSkillTargets(skills, "")).toHaveLength(3);
  });

  it("选择后插入 /skill-id 和空格", () => {
    expect(applySkillInvocation("/alp", { query: "alp", end: 4 }, "alpha")).toEqual({
      text: "/alpha ",
      caret: 7,
    });
  });
});
