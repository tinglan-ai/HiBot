import { describe, expect, it } from "vitest";
import { describeSuccess, explainFailure } from "../src/builtin-control.js";

/**
 * 操作界面的两段纯文案：失败怎么解释、成功怎么描述。
 *
 * 这两段是**产品行为**，不是日志：模型读到"「计算器」里没有叫「七」的控件，
 * 名字必须逐字一致"才会去重读界面；读到"已点击「七」"才知道下一步该干什么。
 * 写错一个字，模型就会在下一次调用里做错事。
 */

const hints = { window: "计算器", name: "七" };
const win = { title: "计算器", proc: "CalculatorApp" };
const el = { type: "Button", name: "七" };

describe("explainFailure：脚本的 reason 翻成人话", () => {
  it("读不到前台窗口时说清该怎么办", () => {
    const error = explainFailure({ ok: false, reason: "nowindow" }, { name: "七" });
    expect(error.message).toContain("没有拿到前台窗口");
    expect(error.message).toContain("list_windows");
  });

  it("找错了窗口名时把那个名字回给模型", () => {
    const error = explainFailure({ ok: false, reason: "nowindow" }, hints);
    expect(error.message).toContain("计算器");
  });

  it("控件名对不上时强调「逐字一致」——差一个全角空格就找不到", () => {
    const error = explainFailure({ ok: false, reason: "noelement", window: win, name: "七" }, hints);
    expect(error.message).toContain("「七」");
    expect(error.message).toContain("逐字一致");
    expect(error.message).toContain("计算器");
  });

  it("同名控件不止一个时把类型列出来，而不是替模型猜一个", () => {
    const error = explainFailure(
      { ok: false, reason: "ambiguous", count: 2, types: ["Button", "Text"], window: win, name: "保存" },
      hints,
    );
    expect(error.message).toContain("2 个控件都叫「保存」");
    expect(error.message).toContain("Button / Text");
    expect(error.message).toContain("别让我猜");
  });

  it("控件不支持这个动作时指回去看「可点 / 可输入」标记", () => {
    const error = explainFailure({ ok: false, reason: "nopattern", window: win, element: el }, hints);
    expect(error.message).toContain("不支持这个动作");
    expect(error.message).toContain("可点");
    expect(error.message).toContain("可输入");
  });

  it("灰掉的控件说「按了不会有任何效果」，并指出去让它变可用", () => {
    // 与「不支持这个动作」必须分开：那个是"控件没有这种东西"，这个是"现在不能按"，
    // 用户要做的事完全不同（等加载完 / 先勾上前面的选项），而模型该换时机而不是换控件
    const error = explainFailure({ ok: false, reason: "disabled", msaa: true, window: win, name: "下一步" }, hints);
    expect(error.message).toContain("灰的");
    expect(error.message).toContain("不会有任何效果");
    expect(error.message).toContain("可用");
    expect(error.message).not.toContain("不支持这个动作");
  });

  it("底层抛异常时把原因带出来，不吞", () => {
    const error = explainFailure({ ok: false, reason: "failed", detail: "元素已失效" }, hints);
    expect(error.message).toContain("元素已失效");
  });
});

describe("describeSuccess：动了什么要说清", () => {
  it("点击", () => {
    expect(describeSuccess({ ok: true, window: win, element: el, pattern: "Invoke", action: "auto" })).toBe(
      "已点击在「计算器」里的「七」（Button）。",
    );
  });

  it("经典界面走旧版接口兜底：说法与 UIA 那条路一字不差（用户不关心我们走哪条）", () => {
    // 对用户来说"按钮被按下了"就是被按下了；接口是哪一条是实现细节，
    // 换成另一套措辞只会让他以为出了两种不同的结果
    expect(describeSuccess({ ok: true, window: win, element: el, pattern: "MsaaInvoke", action: "invoke" })).toBe(
      describeSuccess({ ok: true, window: win, element: el, pattern: "Invoke", action: "invoke" }),
    );
    expect(
      describeSuccess({ ok: true, window: win, element: el, pattern: "MsaaSetValue", action: "setvalue", after: "你好" }),
    ).toBe(describeSuccess({ ok: true, window: win, element: el, pattern: "Value", action: "setvalue", after: "你好" }));
  });

  it("选中：只在校中时说「现在处于选中状态」", () => {
    const on = describeSuccess({ ok: true, window: win, element: el, pattern: "SelectionItem", after: "True" });
    expect(on).toContain("已选中");
    expect(on).toContain("现在处于选中状态");
    const off = describeSuccess({ ok: true, window: win, element: el, pattern: "SelectionItem", after: "False" });
    expect(off).not.toContain("现在处于选中状态");
  });

  it("切换：On/Off 换成开/关，认不出的状态说「未知」而不是瞎猜", () => {
    expect(describeSuccess({ ok: true, window: win, element: el, pattern: "Toggle", after: "On" })).toContain(
      "现在是开",
    );
    expect(describeSuccess({ ok: true, window: win, element: el, pattern: "Toggle", after: "Off" })).toContain(
      "现在是关",
    );
    expect(describeSuccess({ ok: true, window: win, element: el, pattern: "Toggle", after: "??" })).toContain(
      "现在是未知",
    );
  });

  it("展开与收起是两句话，不能都说「展开了」", () => {
    expect(describeSuccess({ ok: true, window: win, element: el, pattern: "ExpandCollapse", action: "expand" })).toContain(
      "已展开",
    );
    expect(
      describeSuccess({ ok: true, window: win, element: el, pattern: "ExpandCollapse", action: "collapse" }),
    ).toContain("已收起");
  });

  it("填值把读回来的内容也报出来——那才是「真的写进去了」的证据", () => {
    const text = describeSuccess({ ok: true, window: win, element: el, pattern: "Value", after: "你好" });
    expect(text).toContain("已把");
    expect(text).toContain("「你好」");
  });

  it("超长的值截到 80 个字并加省略号", () => {
    const long = "字".repeat(120);
    const text = describeSuccess({ ok: true, window: win, element: el, pattern: "Value", after: long });
    expect(text).toContain("…");
    expect(text.length).toBeLessThan(long.length);
  });

  it("窗口名拿不到时不留一个空的「」", () => {
    const text = describeSuccess({ ok: true, element: el, pattern: "Invoke" });
    expect(text).toBe("已点击的「七」（Button）。");
    expect(text).not.toContain("「」");
  });
});
