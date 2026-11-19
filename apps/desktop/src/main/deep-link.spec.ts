import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEEP_LINK_PROTOCOL,
  MAX_DEEP_LINK_LENGTH,
  describeRegistration,
  findDeepLink,
  parseDeepLink,
} from "./deep-link.js";

/**
 * 深链是外部输入：任何程序、任何网页都能构造一条 hibot:// 丢给系统。
 * 这组用例守的就是"不认识的一律当无效，绝不抛、绝不猜"。
 */
describe("深链解析", () => {
  it("三个已知目标都解析得出来", () => {
    expect(parseDeepLink("hibot://open/approvals")).toEqual({ kind: "approvals" });
    expect(parseDeepLink("hibot://open/tasks")).toEqual({ kind: "tasks" });
    expect(parseDeepLink("hibot://open/session/0192ab34cd56-77aa-4c1d-9f00-112233445566")).toEqual({
      kind: "session",
      sessionId: "0192ab34cd56-77aa-4c1d-9f00-112233445566",
    });
  });

  it("协议与 host 大小写不敏感，路径不敏感之外的部分照原样比", () => {
    expect(parseDeepLink("HIBOT://OPEN/approvals")).toEqual({ kind: "approvals" });
    // 路径大小写是我们自己定的规矩：/Approvals 不是 approvals，别偷偷认
    expect(parseDeepLink("hibot://open/Approvals")).toBeNull();
  });

  it("首尾空白与重复斜杠不影响解析（Windows 传参偶有多余空格）", () => {
    expect(parseDeepLink("  hibot://open//approvals  ")).toEqual({ kind: "approvals" });
  });

  it("不认识的协议、host、路径一律 null，不抛", () => {
    expect(parseDeepLink("https://open/approvals")).toBeNull();
    expect(parseDeepLink("hibot://settings/approvals")).toBeNull();
    expect(parseDeepLink("hibot://open/unknown")).toBeNull();
    expect(parseDeepLink("hibot://open/approvals/extra")).toBeNull();
    // 不透明路径写法（没有 //）不是我们支持的形状
    expect(parseDeepLink("hibot:open/approvals")).toBeNull();
  });

  it("会话 id 只收安全字符：路径穿越、空格、脚本片段全部无效", () => {
    expect(parseDeepLink("hibot://open/session/")).toBeNull();
    expect(parseDeepLink("hibot://open/session/a/b")).toBeNull();
    expect(parseDeepLink("hibot://open/session/..%2F..%2Fetc")).toBeNull();
    expect(parseDeepLink("hibot://open/session/a%20b")).toBeNull();
    expect(parseDeepLink("hibot://open/session/%3Cscript%3E")).toBeNull();
    // 坏的百分号编码连解码都过不去
    expect(parseDeepLink("hibot://open/session/%E0%A4%A")).toBeNull();
    expect(parseDeepLink(`hibot://open/session/${"a".repeat(129)}`)).toBeNull();
  });

  it("非字符串、空串、超长串都当无效输入", () => {
    expect(parseDeepLink(undefined)).toBeNull();
    expect(parseDeepLink(null)).toBeNull();
    expect(parseDeepLink(42)).toBeNull();
    expect(parseDeepLink({ kind: "approvals" })).toBeNull();
    expect(parseDeepLink("")).toBeNull();
    expect(parseDeepLink("   ")).toBeNull();
    expect(parseDeepLink(`hibot://open/session/${"a".repeat(MAX_DEEP_LINK_LENGTH)}`)).toBeNull();
  });
});

describe("从 argv 里找深链", () => {
  it("混在开关里也能挑出来（首启与 second-instance 共用这条）", () => {
    const argv = ["C:\\app\\electron.exe", "D:\\项目\\HiBot\\apps\\desktop", "--user-data-dir=C:\\tmp\\x", "hibot://open/tasks"];
    expect(findDeepLink(argv)).toEqual({ kind: "tasks" });
  });

  it("没有深链时返回 null（普通第二次启动不该跳任何地方）", () => {
    expect(findDeepLink(["electron.exe", "apps/desktop", "--hidden"])).toBeNull();
    expect(findDeepLink([])).toBeNull();
  });

  it("无效的 hibot: 参数跳过，不算找到", () => {
    expect(findDeepLink(["hibot://open/unknown", "hibot://open/approvals"])).toEqual({ kind: "approvals" });
    expect(findDeepLink(["hibot://open/unknown"])).toBeNull();
  });

  it("非 hibot: 开头的参数根本不进解析", () => {
    expect(findDeepLink(["https://example.com/hibot://open/tasks"])).toBeNull();
  });
});

/**
 * 注册给系统的命令。
 *
 * 这段逻辑以前埋在 main/index.ts 里，只能靠"读代码相信它"；拆成纯函数之后，
 * 至少"会注册成什么"这条能被断言，--print-protocol 打印的也是同一份结果。
 * 注意它证明的只是**算出来的命令**：注册表有没有真的被写进去，本仓库仍然没有自动化覆盖。
 */
describe("注册成什么命令", () => {
  const execPath = "C:\\Program Files\\HiBot\\HiBot.exe";

  it("打包版只登记 exe，不塞入口参数（系统只把 URL 交给它）", () => {
    expect(describeRegistration({ defaultApp: false, execPath })).toEqual({
      protocol: DEEP_LINK_PROTOCOL,
      executable: execPath,
      args: [],
    });
  });

  it("开发版必须把应用入口一起交出去：少了它系统只会启动一个裸的 electron.exe", () => {
    const plan = describeRegistration({ defaultApp: true, execPath, entry: "apps/desktop" });
    expect(plan.args).toEqual([resolve("apps/desktop")]);
    expect(plan.executable).toBe(execPath);
  });

  it("开发版拿不到入口时退回只登记协议名（老行为，别在这里抛异常）", () => {
    expect(describeRegistration({ defaultApp: true, execPath, entry: undefined }).args).toEqual([]);
  });
});
