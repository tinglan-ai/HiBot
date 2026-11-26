import { describe, expect, it } from "vitest";
import { ALL_TOOLS } from "../src/all-tools.js";
import { listWindowsTool, readUiTreeTool } from "../src/builtin-screen.js";
import { selectTools } from "../src/select.js";
import {
  looksSparseTree,
  legacyTreeNote,
  parseScreenCapture,
  parseWindowList,
  renderScreenTree,
  renderWindowList,
  ScreenParseError,
  sensitiveReason,
  type ScreenNode,
} from "../src/screen.js";

/** 一个最小的节点：各用例只改自己关心的那几项。 */
function node(over: Partial<ScreenNode> = {}): ScreenNode {
  return {
    type: "Button",
    name: "确定",
    value: "",
    rect: { x: 100, y: 200, width: 80, height: 20 },
    depth: 0,
    clickable: false,
    editable: false,
    offscreen: false,
    disabled: false,
    ...over,
  };
}

describe("sensitiveReason：哪些窗口不许读", () => {
  it("密码管理器挡得住，普通应用放行", () => {
    expect(sensitiveReason({ title: "1Password", process: "1Password" })).toBe("密码管理器");
    expect(sensitiveReason({ title: "KeePass 数据库", process: "KeePass" })).toBe("密码管理器");
    expect(sensitiveReason({ title: "记事本", process: "notepad" })).toBeNull();
    expect(sensitiveReason({ title: "Windows - 文件资源管理器", process: "explorer" })).toBeNull();
  });

  it("银行、支付、系统提权各自有自己的说法", () => {
    expect(sensitiveReason({ title: "个人网上银行", process: "iexplore" })).toBe("银行");
    expect(sensitiveReason({ title: "支付宝安全中心", process: "chrome" })).toBe("支付");
    expect(sensitiveReason({ title: "用户账户控制", process: "consent" })).toBe("系统提权弹窗");
    expect(sensitiveReason({ title: "凭据管理器", process: "rundll32" })).toBe("系统凭据");
  });

  it("只看标题与进程名：进程名命中同样算", () => {
    expect(sensitiveReason({ title: "工作台", process: "Bitwarden.exe" })).toBe("密码管理器");
  });

  it("空标题 + 普通进程不会误伤", () => {
    expect(sensitiveReason({ title: "", process: "explorer" })).toBeNull();
  });
});

describe("parseWindowList：子进程输出", () => {
  it("数组正常解析，字段映射成 ScreenRect", () => {
    const got = parseWindowList(
      '[{"name":"记事本","proc":"notepad","pid":42,"x":10,"y":20,"w":300,"h":200}]',
    );
    expect(got).toHaveLength(1);
    expect(got[0]).toEqual({
      title: "记事本",
      process: "notepad",
      pid: 42,
      rect: { x: 10, y: 20, width: 300, height: 200 },
    });
  });

  it("只有一个窗口时 ConvertTo-Json 会退化成对象，也要收下", () => {
    const got = parseWindowList('{"name":"记事本","pid":1,"x":0,"y":0,"w":100,"h":100}');
    expect(got).toHaveLength(1);
    // 进程名缺失时给空串，不是 undefined：调用方按字符串处理
    expect(got[0]?.process).toBe("");
  });

  it("空输出是「没有窗口」而不是错误", () => {
    expect(parseWindowList("   ")).toEqual([]);
  });

  it("坏 JSON / 结构不对都要抛，绝不降级成空列表", () => {
    // 降级成空列表会让界面说"屏幕上什么都没有"，那是一句谎话
    expect(() => parseWindowList("{oops")).toThrow(ScreenParseError);
    expect(() => parseWindowList('[{"name":"x"}]')).toThrow(ScreenParseError);
  });
});

describe("parseScreenCapture：控件树", () => {
  it("标题、进程、节点都解析出来，缺省字段回落为 false / 空串", () => {
    const got = parseScreenCapture(
      '{"title":"记事本","proc":"notepad","nodes":[{"t":"Button","x":1,"y":2,"w":3,"h":4,"d":2}]}',
    );
    expect(got.title).toBe("记事本");
    expect(got.process).toBe("notepad");
    expect(got.nodes).toHaveLength(1);
    expect(got.nodes[0]).toEqual({
      type: "Button",
      name: "",
      value: "",
      rect: { x: 1, y: 2, width: 3, height: 4 },
      depth: 2,
      clickable: false,
      editable: false,
      offscreen: false,
      disabled: false,
    });
  });

  it("没找到窗口时 title 是空串（调用方据此说人话），不是抛错", () => {
    const got = parseScreenCapture('{"title":"","nodes":[]}');
    expect(got.title).toBe("");
    expect(got.nodes).toEqual([]);
  });

  it("脚本回 {ok:false, reason} 时当成「没找到」，不是解析失败", () => {
    // 读不到窗口时脚本不回 title/nodes——把它当解析失败，用户会看到
    // 「读界面失败」这种技术话，而真相只是"这个窗口不在"
    const got = parseScreenCapture('{"ok":false,"reason":"nowindow"}');
    expect(got.title).toBe("");
    expect(got.nodes).toEqual([]);
  });

  it("空输出与坏结构都要抛", () => {
    expect(() => parseScreenCapture("")).toThrow(ScreenParseError);
    expect(() => parseScreenCapture('{"nodes":"oops"}')).toThrow(ScreenParseError);
  });

  it("msaa 标记：脚本说退了旧版接口才是 true，没说就是 false", () => {
    // 这件事必须保守：误判成 true 会让界面给 UIA 正常的窗口加一句"这是经典界面"的鬼话
    expect(parseScreenCapture('{"title":"A","nodes":[],"msaa":true}').msaa).toBe(true);
    expect(parseScreenCapture('{"title":"A","nodes":[],"msaa":false}').msaa).toBe(false);
    expect(parseScreenCapture('{"title":"A","nodes":[]}').msaa).toBe(false);
    // 旧宿主没有这个字段，也当成 UIA 读的
    expect(parseScreenCapture('{"title":"A","nodes":[],"msaa":null}').msaa).toBe(false);
    // 但类型不对是要抛的：这是我们自己脚本的 bug，按"读界面失败"喊出来比悄悄忽略好
    expect(() => parseScreenCapture('{"title":"A","nodes":[],"msaa":"yes"}')).toThrow(ScreenParseError);
  });
});

describe("legacyTreeNote：退路读来的树要说清是退路", () => {
  it("只有 msaa 那份才加那句话", () => {
    expect(legacyTreeNote(false)).toBe("");
    expect(legacyTreeNote(true)).toContain("MSAA");
    // 说清"可点/可输入是真的能用的"：否则模型看到 Pane/更粗的类型名会不敢动手
    expect(legacyTreeNote(true)).toContain("经典界面");
    expect(legacyTreeNote(true)).toContain("能用");
  });
});

describe("renderWindowList", () => {
  it("带标题、进程、pid 与左上角坐标", () => {
    const text = renderWindowList([
      { title: "记事本", process: "notepad", pid: 7, rect: { x: 10, y: 20, width: 300, height: 200 } },
    ]);
    expect(text).toContain("「记事本」");
    expect(text).toContain("notepad");
    expect(text).toContain("pid 7");
    expect(text).toContain("(10,20)");
    expect(text).toContain("300x200");
  });

  it("一个窗口都没有时说一句人话", () => {
    expect(renderWindowList([])).toBe("屏幕上没有可见的窗口。");
  });
});

describe("renderScreenTree", () => {
  it("每行给中心点坐标——模型要的是能直接点的那个点", () => {
    const text = renderScreenTree([node()]);
    // 100 + 80/2 = 140，200 + 20/2 = 210
    expect(text).toBe("Button「确定」 @(140,210) 80x20");
  });

  it("缩进跟 depth 走，标记跟着能力位走", () => {
    const text = renderScreenTree([
      node({ type: "Window", name: "记事本", depth: 0, rect: { x: 0, y: 0, width: 400, height: 300 } }),
      node({ depth: 1, clickable: true }),
      node({ depth: 2, type: "Edit", name: "搜索", value: "已输入", editable: true, rect: { x: 0, y: 0, width: 10, height: 10 } }),
    ]);
    const lines = text.split("\n");
    expect(lines[0]).toBe("Window「记事本」 @(200,150) 400x300");
    expect(lines[1]).toBe("  Button「确定」 @(140,210) 80x20 · 可点");
    expect(lines[2]).toBe("    Edit「搜索」=已输入 @(5,5) 10x10 · 可输入");
  });

  it("灰掉与离屏各有自己的标记：这两件事对「该不该点」影响完全相反", () => {
    const text = renderScreenTree([node({ disabled: true }), node({ offscreen: true })]);
    expect(text.split("\n")[0]).toContain("· 灰");
    expect(text.split("\n")[1]).toContain("· 离屏");
  });

  it("超长名字与值都按码点截断，不切半个 emoji", () => {
    const long = "🎉".repeat(80);
    const text = renderScreenTree([node({ name: long, value: long })]);
    expect(text).toContain("…");
    // 截断后仍然是合法字符串（没有孤立的代理项）
    expect([...text].every((ch) => ch.codePointAt(0) !== 0xd83c)).toBe(true);
  });

  it("值与名字一样时只写一次——两遍不增加信息，只吃 token", () => {
    expect(renderScreenTree([node({ name: "appcompat", value: "appcompat" })])).toBe(
      "Button「appcompat」 @(140,210) 80x20",
    );
    // 不同的才写：输入框的名字是「搜索」，值是用户打的字
    expect(renderScreenTree([node({ name: "搜索", value: "汉堡" })])).toContain("=汉堡");
  });

  it("双向文本控制符被去掉：它们在终端里看不见，却照样占 token", () => {
    // 真机读资源管理器的日期列拿到的是 "‎2026/‎8/‎27"
    const text = renderScreenTree([node({ name: "", value: "‎2026/‎8/‎27" })]);
    expect(text).toContain("=2026/8/27");
    expect(text).not.toContain("‎");
  });

  it("空树说一句人话", () => {
    expect(renderScreenTree([])).toBe("这个窗口没有可访问的控件。");
  });
});

describe("looksSparseTree：Chromium 预热的判据", () => {
  it("空树不算稀疏（那是真的没有控件，重读也不会变多）", () => {
    expect(looksSparseTree([])).toBe(false);
  });

  it("十几个节点算稀疏——真实界面不可能只有这么点", () => {
    expect(looksSparseTree(Array.from({ length: 14 }, () => node()))).toBe(true);
  });

  it("几十个节点就够了，不要为一棵正常的树白等 400ms", () => {
    expect(looksSparseTree(Array.from({ length: 40 }, () => node()))).toBe(false);
  });
});

/** 一段话会让模型拿到哪些工具名（工作区档、没有后台任务、没用过工具） */
function names(text: string): string[] {
  return selectTools({ text, tier: "workspace", hasLiveJobs: false, recentTools: [] }, ALL_TOOLS).map((t) => t.name);
}

describe("按需投喂：屏幕类工具跟着屏幕意图出现", () => {
  it("说「看看我屏幕上」会带上这两个工具", () => {
    expect(names("看看我屏幕上开着什么")).toContain("list_windows");
    expect(names("看看我屏幕上开着什么")).toContain("read_ui_tree");
  });

  it("让它点一下按钮也算屏幕意图", () => {
    expect(names("点一下那个保存按钮")).toContain("read_ui_tree");
  });

  it("闲聊不带（只花 token 不干活）", () => {
    expect(names("今天天气怎么样")).not.toContain("read_ui_tree");
  });

  it("两个都是只读档就能用：看屏幕不该要「工作区」档", () => {
    expect(listWindowsTool.minTier).toBe("readonly");
    expect(readUiTreeTool.minTier).toBe("readonly");
  });
});

describe("真机：Windows 上真的读一次窗口列表", () => {
  it.skipIf(process.platform !== "win32")("能读到至少一个可见窗口", async () => {
    const result = await listWindowsTool.execute({}, {
      workspaceRoot: process.cwd(),
      tier: "readonly",
      signal: new AbortController().signal,
    });
    expect(result.isError).toBeUndefined();
    expect(result.content.length).toBeGreaterThan(0);
    // 结果里不该出现敏感分类的窗口
    expect(result.content).not.toContain("密码管理器");
  }, 30_000);
});
