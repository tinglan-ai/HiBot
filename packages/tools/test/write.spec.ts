import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deletePathTool, editFileTool, writeFileTool } from "../src/builtin-write.js";
import { decide } from "../src/decide.js";
import { ToolError } from "../src/types.js";

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hibot-write-"));
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* 临时目录留给系统清理 */
  }
});

const ctx = () => ({ workspaceRoot: root, tier: "workspace" as const, signal: new AbortController().signal });

describe("write_file", () => {
  it("新建文件并报出新增行数", async () => {
    const r = await writeFileTool.execute({ path: "notes.md", content: "第一行\n第二行\n" }, ctx());
    expect(r.content).toContain("已创建");
    expect(r.content).toContain("+2");
    expect(readFileSync(join(root, "notes.md"), "utf8")).toBe("第一行\n第二行\n");
  });

  it("覆盖前把原内容备份到 .backup/，且能读回来", async () => {
    writeFileSync(join(root, "a.txt"), "原始内容\n", "utf8");
    const r = await writeFileTool.execute({ path: "a.txt", content: "新内容\n" }, ctx());

    expect(r.content).toContain("已覆盖");
    expect(r.content).toContain(".backup/");
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("新内容\n");

    const backups = readdirSync(join(root, ".backup"));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(root, ".backup", backups[0] ?? "missing"), "utf8")).toBe("原始内容\n");
  });

  it("同一文件备份最多留 5 份（不然改一百次就长出一百个文件）", async () => {
    writeFileSync(join(root, "b.txt"), "v0", "utf8");
    for (let i = 1; i <= 8; i += 1) {
      await writeFileTool.execute({ path: "b.txt", content: `v${i}` }, ctx());
    }
    expect(readdirSync(join(root, ".backup")).length).toBeLessThanOrEqual(5);
  });

  it("父目录不存在时报可读错误，不擅自建目录", async () => {
    await expect(
      writeFileTool.execute({ path: "missing/dir/a.txt", content: "x" }, ctx()),
    ).rejects.toThrow(/目录不存在/);
    expect(existsSync(join(root, "missing"))).toBe(false);
  });

  it("路径逃出工作区时硬拒绝", async () => {
    await expect(writeFileTool.execute({ path: "../../evil.txt", content: "x" }, ctx())).rejects.toThrow(
      ToolError,
    );
  });

  it("不往 .git 里写", async () => {
    mkdirSync(join(root, ".git"), { recursive: true });
    await expect(writeFileTool.execute({ path: ".git/hook", content: "x" }, ctx())).rejects.toThrow(/不允许写入/);
  });

  it("写到一半不会有半截文件：临时文件不残留", async () => {
    await writeFileTool.execute({ path: "clean.txt", content: "abc" }, ctx());
    expect(readdirSync(root).filter((n) => n.includes("hibot-tmp"))).toHaveLength(0);
  });
});

describe("edit_file", () => {
  it("唯一匹配时精确替换，且不动其它内容", async () => {
    writeFileSync(join(root, "code.ts"), "const a = 1;\nconst b = 2;\n", "utf8");
    const r = await editFileTool.execute(
      { path: "code.ts", old_string: "const b = 2;", new_string: "const b = 3;" },
      ctx(),
    );
    expect(r.content).toContain("已修改");
    expect(readFileSync(join(root, "code.ts"), "utf8")).toBe("const a = 1;\nconst b = 3;\n");
  });

  it("找不到原文时报错并提示先读文件，不猜", async () => {
    writeFileSync(join(root, "x.txt"), "hello", "utf8");
    await expect(
      editFileTool.execute({ path: "x.txt", old_string: "world", new_string: "y" }, ctx()),
    ).rejects.toThrow(/找不到这段原文/);
  });

  it("出现多次时拒绝改（改错一处比不改正糟）", async () => {
    writeFileSync(join(root, "dup.txt"), "todo\ntodo\ntodo\n", "utf8");
    await expect(
      editFileTool.execute({ path: "dup.txt", old_string: "todo", new_string: "done" }, ctx()),
    ).rejects.toThrow(/出现了 3 次/);
  });

  it("文件不存在时报错", async () => {
    await expect(
      editFileTool.execute({ path: "nope.txt", old_string: "a", new_string: "b" }, ctx()),
    ).rejects.toThrow(ToolError);
  });

  it("new_string 里的 $& 按字面量写入，不被当替换模板", async () => {
    writeFileSync(join(root, "dollar-amp.txt"), "VALUE\n", "utf8");
    await editFileTool.execute({ path: "dollar-amp.txt", old_string: "VALUE", new_string: "[$&]" }, ctx());
    expect(readFileSync(join(root, "dollar-amp.txt"), "utf8")).toBe("[$&]\n");
  });

  it("new_string 里的 $1 按字面量写入", async () => {
    writeFileSync(join(root, "dollar-one.txt"), "VALUE\n", "utf8");
    await editFileTool.execute({ path: "dollar-one.txt", old_string: "VALUE", new_string: "[$1]" }, ctx());
    expect(readFileSync(join(root, "dollar-one.txt"), "utf8")).toBe("[$1]\n");
  });

  it("new_string 里的 $$ 按字面量写入，不会塌缩成 $", async () => {
    writeFileSync(join(root, "dollar-dollar.txt"), "VALUE\n", "utf8");
    await editFileTool.execute({ path: "dollar-dollar.txt", old_string: "VALUE", new_string: "[$$]" }, ctx());
    expect(readFileSync(join(root, "dollar-dollar.txt"), "utf8")).toBe("[$$]\n");
  });
});

describe("delete_path", () => {
  it("删文件", async () => {
    writeFileSync(join(root, "gone.txt"), "x", "utf8");
    const r = await deletePathTool.execute({ path: "gone.txt" }, ctx());
    expect(r.content).toContain("已删除");
    expect(existsSync(join(root, "gone.txt"))).toBe(false);
  });

  it("非空目录不带 recursive 时拒绝，并说清楚还有多少项", async () => {
    mkdirSync(join(root, "build"));
    writeFileSync(join(root, "build", "a.js"), "x");
    await expect(deletePathTool.execute({ path: "build" }, ctx())).rejects.toThrow(/不是空的/);
    expect(existsSync(join(root, "build", "a.js"))).toBe(true);
  });

  it("recursive=true 时整个目录删掉，并报出条目数", async () => {
    mkdirSync(join(root, "out", "sub"), { recursive: true });
    writeFileSync(join(root, "out", "a.txt"), "x");
    writeFileSync(join(root, "out", "sub", "b.txt"), "x");

    const r = await deletePathTool.execute({ path: "out", recursive: true }, ctx());
    expect(r.content).toContain("3 项");
    expect(existsSync(join(root, "out"))).toBe(false);
  });

  it("删不存在的东西时报错", async () => {
    await expect(deletePathTool.execute({ path: "ghost" }, ctx())).rejects.toThrow(/不存在/);
  });

  it("path 为 . 且 recursive 时拒绝，工作区根原样保留", async () => {
    writeFileSync(join(root, "keep.txt"), "不能删", "utf8");
    await expect(deletePathTool.execute({ path: ".", recursive: true }, ctx())).rejects.toMatchObject({
      code: "PATH_DENIED",
    });
    expect(readFileSync(join(root, "keep.txt"), "utf8")).toBe("不能删");
  });

  it("递归删除目标内部有 .git 时拒绝，不碰仓库历史", async () => {
    mkdirSync(join(root, "repo", ".git"), { recursive: true });
    writeFileSync(join(root, "repo", ".git", "config"), "[core]\n", "utf8");
    await expect(deletePathTool.execute({ path: "repo", recursive: true }, ctx())).rejects.toThrow(/敏感目录/);
    expect(existsSync(join(root, "repo", ".git", "config"))).toBe(true);
  });

  it("node_modules 这类普通目录仍可递归删除", async () => {
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(root, "node_modules", "pkg", "index.js"), "x", "utf8");
    const r = await deletePathTool.execute({ path: "node_modules", recursive: true }, ctx());
    expect(r.content).toContain("已删除目录");
    expect(existsSync(join(root, "node_modules"))).toBe(false);
  });
});

describe("这一轮的快照（B0）", () => {
  it("有 runId 时走文件历史，不再自己算时间戳目录", async () => {
    writeFileSync(join(root, "a.txt"), "原始内容\n", "utf8");
    const tracked: string[] = [];
    const r = await writeFileTool.execute(
      { path: "a.txt", content: "新内容\n" },
      {
        ...ctx(),
        runId: "run-1",
        fileSnapshots: {
          track: (abs: string) => {
            tracked.push(abs);
            return { note: "原内容已留快照" };
          },
        },
      },
    );
    expect(tracked).toEqual([join(root, "a.txt")]);
    expect(r.content).toContain("原内容已留快照");
    // 两套备份同时存在，用户会去错的地方找
    expect(existsSync(join(root, ".backup"))).toBe(false);
  });

  it("新建文件时也叫一声：引擎要靠它记 absent，撤销才能删掉这个新文件", async () => {
    const tracked: string[] = [];
    const r = await writeFileTool.execute(
      { path: "new.txt", content: "x" },
      {
        ...ctx(),
        runId: "run-2",
        fileSnapshots: {
          track: (abs: string) => {
            tracked.push(abs);
            return { note: "" };
          },
        },
      },
    );
    expect(tracked).toEqual([join(root, "new.txt")]);
    // 空 note 不该在结果里留一个空行
    expect(r.content).not.toContain("备份");
  });

  it("没有 runId 时仍走旧的时间戳备份：老调用方不能失去备份", async () => {
    writeFileSync(join(root, "b.txt"), "原始\n", "utf8");
    const r = await writeFileTool.execute({ path: "b.txt", content: "新\n" }, ctx());
    expect(r.content).toContain(".backup");
  });

  it("有 runId 却没有快照入口时退回旧备份，而不是悄悄不备", async () => {
    writeFileSync(join(root, "c.txt"), "原始\n", "utf8");
    const r = await writeFileTool.execute({ path: "c.txt", content: "新\n" }, { ...ctx(), runId: "run-3" });
    expect(r.content).toContain(".backup");
  });

  it("delete_path 删文件前也记快照，否则删掉的东西撤销不回来", async () => {
    writeFileSync(join(root, "gone.txt"), "x", "utf8");
    const tracked: string[] = [];
    const r = await deletePathTool.execute(
      { path: "gone.txt" },
      {
        ...ctx(),
        runId: "run-4",
        fileSnapshots: {
          track: (abs: string) => {
            tracked.push(abs);
            return { note: "原内容已留快照" };
          },
        },
      },
    );
    expect(tracked).toEqual([join(root, "gone.txt")]);
    expect(r.content).toContain("原内容已留快照");
    expect(existsSync(join(root, "gone.txt"))).toBe(false);
  });
});

describe("工作区外路径的批准标记", () => {
  it("full 档带批准标记时真的写到工作区外", async () => {
    const outside = mkdtempSync(join(tmpdir(), "hibot-write-outside-"));
    const target = join(outside, "approved.txt");
    try {
      const r = await writeFileTool.execute(
        { path: target, content: "越界写入" },
        { workspaceRoot: root, tier: "full", outsideApproved: true, signal: new AbortController().signal },
      );
      expect(r.content).toContain("已创建");
      expect(readFileSync(target, "utf8")).toBe("越界写入");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("workspace 档即使带了标记也不放行工作区外写入", async () => {
    const outside = mkdtempSync(join(tmpdir(), "hibot-write-outside-"));
    const target = join(outside, "denied.txt");
    try {
      await expect(
        writeFileTool.execute(
          { path: target, content: "不该写进去" },
          { workspaceRoot: root, tier: "workspace", outsideApproved: true, signal: new AbortController().signal },
        ),
      ).rejects.toMatchObject({ code: "PATH_OUTSIDE" });
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("删除必须每次审批", () => {
  it("delete_path 在工作区内也要求确认，且不提供记住", () => {
    const d = decide({ workspaceRoot: root, tool: deletePathTool, args: { path: "a.txt" }, tier: "workspace" });
    expect(d.verdict).toBe("ask");
    expect(d.ruleId).toBe("tool.always_ask");
    expect(d.grantScope).toBeNull();
  });

  it("write_file / edit_file 在工作区内直接放行（工作区档就是信任工作区）", () => {
    for (const tool of [writeFileTool, editFileTool]) {
      const d = decide({ workspaceRoot: root, tool, args: { path: "a.txt" }, tier: "workspace" });
      expect(d.verdict, tool.name).toBe("allow");
    }
  });

  it("只读档写不了任何东西", () => {
    const d = decide({ workspaceRoot: root, tool: writeFileTool, args: { path: "a.txt" }, tier: "readonly" });
    expect(d.verdict).toBe("deny");
  });
});
