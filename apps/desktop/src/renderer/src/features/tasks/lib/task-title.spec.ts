import { describe, expect, it } from "vitest";
import { taskTitle } from "./task-title.js";

/**
 * 标题规则是"给人看"的约定，不是自然语言生成：
 * 每一条都在下面钉死一个结果，改规则时先看这里会不会红。
 */

/** 孤立的代理对（半个 emoji）：按 UTF-16 单元切字符串就会切出这种东西 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** 命令 → 标题。表的顺序就是用例的顺序，新增规则时照着补一行 */
const CASES: ReadonlyArray<readonly [string, string]> = [
  // 构建：打包、编译、出产物
  ["pnpm build", "构建"],
  ["npm run build", "构建"],
  ["tsc -p .", "构建"],
  // 跑测试
  ["pnpm test", "跑测试"],
  ["vitest run", "跑测试"],
  ["npx playwright test", "跑测试"],
  // git 只读命令
  ["git status", "查看 git 状态"],
  ["git log", "查看 git 状态"],
  // 脚本：带上文件名，用户才知道跑的是哪个
  ["node xxx.js", "运行脚本 · xxx.js"],
  ["python a.py", "运行脚本 · a.py"],
  // 装依赖
  ["npm install", "装依赖"],
  ["pnpm add", "装依赖"],
  // 删除
  ["rm -rf build", "删除"],
  ["del /s x", "删除"],
  // 下载
  ["curl", "下载"],
  ["Invoke-WebRequest", "下载"],
];

describe("taskTitle：认得出的命令说人话", () => {
  for (const [command, title] of CASES) {
    it(`${command} → ${title}`, () => {
      expect(taskTitle(command)).toBe(title);
    });
  }
});

describe("taskTitle：细节规则", () => {
  it("前缀转发词要剥掉：corepack / npx 后面的动作才是真的动作", () => {
    // 这就是本仓库的验证命令本身，剥不掉就只能显示一长串原文
    expect(taskTitle("corepack pnpm --filter @hibot/desktop test")).toBe("跑测试");
    expect(taskTitle("npx vitest run")).toBe("跑测试");
  });

  it("链式命令按出现的第一个动作定性", () => {
    expect(taskTitle("npm install && npm run build")).toBe("装依赖");
    expect(taskTitle("npm run build && npm test")).toBe("构建");
  });

  it("脚本名带分档后缀：只看冒号前那截", () => {
    expect(taskTitle("pnpm test:unit")).toBe("跑测试");
    expect(taskTitle("pnpm run build:web")).toBe("构建");
  });

  it("内联代码没有文件名：只说「运行脚本」，不把代码碎片当文件名", () => {
    // 任务中心里最常见的噪音就是这一条
    const inline = "node -e \"console.log('bg');setTimeout(() => {}, 60000)\"";
    expect(taskTitle(inline)).toBe("运行脚本");
    expect(taskTitle(inline)).not.toContain("console.log");
  });

  it("只有选项的解释器调用（node -v）不是跑脚本：交回原文", () => {
    expect(taskTitle("node -v")).toBe("node -v");
    expect(taskTitle("python --version")).toBe("python --version");
  });

  it("认不出的命令原样返回，绝不编造", () => {
    expect(taskTitle("docker ps -a")).toBe("docker ps -a");
    // git 里会改东西的子命令不硬凑一个「git 操作」的笼统说法
    expect(taskTitle("git commit -m x")).toBe("git commit -m x");
  });

  it("多行脚本按首行定性", () => {
    expect(taskTitle("\n  npm test  \nnode build.js")).toBe("跑测试");
  });

  it("超长命令：前 24 个码点 + 省略号", () => {
    expect(taskTitle("kubectl get pods --all-namespaces -o wide")).toBe("kubectl get pods --all-n…");
  });

  it("超长截断不切半个 emoji：按码点切，一个 emoji 是一个单位", () => {
    const title = taskTitle("🚀".repeat(40));
    expect([...title]).toHaveLength(25); // 24 个码点 + 省略号
    expect(title).toBe(`${"🚀".repeat(24)}…`);
    expect(LONE_SURROGATE.test(title)).toBe(false);
  });

  it("脚本名太长时同样按码点截断", () => {
    const title = taskTitle(`node ${"深".repeat(30)}.js`);
    expect([...title]).toHaveLength(25);
    expect(title.startsWith("运行脚本 · ")).toBe(true);
    expect(title.endsWith("…")).toBe(true);
  });

  it("空命令不崩，也不编一句假的", () => {
    expect(taskTitle("")).toBe("");
    expect(taskTitle("   \n\t ")).toBe("");
  });
});
