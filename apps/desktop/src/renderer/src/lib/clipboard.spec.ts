import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText } from "./clipboard.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("copyText", () => {
  it("把目标路径原样写进剪贴板", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    await expect(copyText("C:\\work\\build")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("C:\\work\\build");
  });

  it("剪贴板拒绝时返回 false，交给界面提示失败", async () => {
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn(async () => Promise.reject(new Error("denied"))) },
    });
    await expect(copyText("C:\\work\\build")).resolves.toBe(false);
  });

  it("没有剪贴板 API 时也返回 false，不抛异常", async () => {
    vi.stubGlobal("navigator", {});
    await expect(copyText("C:\\work\\build")).resolves.toBe(false);
  });
});
