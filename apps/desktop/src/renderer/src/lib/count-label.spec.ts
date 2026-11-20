import { describe, expect, it } from "vitest";
import { archiveCountLabel, countLabel, countText } from "./count-label.js";

/**
 * 「读失败时没有数字」是这一组的核心：0 与旧值都不许出现。
 * 同时钉住反方向——真的读到 0 时必须写 0，不能把空当真、也不能把 0 一律藏掉。
 */
describe("计数标签的三态", () => {
  it("读到了才给数字：0 是有效信息（确实一个都没有），不能藏", () => {
    expect(archiveCountLabel(0, "ok")).toBe("已归档（0）");
    expect(archiveCountLabel(3, "ok")).toBe("已归档（3）");
    expect(countText(0, "ok")).toBe("0");
    expect(countText(3, "ok")).toBe("3");
  });

  it("读失败时一个数字都不给：0 与上次的旧值都不行", () => {
    expect(archiveCountLabel(0, "error")).toBe("已归档");
    expect(archiveCountLabel(7, "error")).toBe("已归档");
    expect(countText(0, "error")).toBeNull();
    expect(countText(7, "error")).toBeNull();
  });

  it("还没读到时不写 0：数字没到就是没到", () => {
    expect(archiveCountLabel(0, "loading")).toBe("已归档");
    expect(countText(0, "loading")).toBe("…");
  });
});

/**
 * 「步骤（N）」「产物（N）」「已记住的授权（N）」共用同一个拼装器。
 *
 * 这三处都吃过同一个亏：请求失败后标题写着 (0)，旁边还补一句"确实没有"。
 * 反过来也要钉住：读成功且确实是 0 时必须写 0，不能把 0 一律藏掉。
 */
describe("小节标题的计数", () => {
  it("读成功：0 也照常写数字", () => {
    expect(countLabel("步骤", 0, "ok")).toBe("步骤（0）");
    expect(countLabel("产物", 0, "ok")).toBe("产物（0）");
    expect(countLabel("已记住的授权", 0, "ok")).toBe("已记住的授权（0）");
    expect(countLabel("步骤", 2, "ok")).toBe("步骤（2）");
  });

  it("读失败：标题只留文字，不给数字（旧值也不行）", () => {
    expect(countLabel("步骤", 0, "error")).toBe("步骤");
    expect(countLabel("产物", 0, "error")).toBe("产物");
    expect(countLabel("已记住的授权", 0, "error")).toBe("已记住的授权");
    expect(countLabel("步骤", 9, "error")).toBe("步骤");
  });

  it("还没读到：同样不给数字", () => {
    expect(countLabel("步骤", 0, "loading")).toBe("步骤");
    expect(countLabel("已记住的授权", 0, "loading")).toBe("已记住的授权");
  });
});
