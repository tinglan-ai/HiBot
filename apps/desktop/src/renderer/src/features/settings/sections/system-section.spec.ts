import { describe, expect, it } from "vitest";
import { describeBundle, diagnosticsNote, exportNote } from "./system-section.js";

/** 一个 meta.counts 形状的包。counts 是唯一被 describeBundle 读的东西，其余字段摆着不走 */
const bundle = (counts: Record<string, number>) => ({
  meta: { formatVersion: 1, scope: "full", exportedAt: 0, appVersion: "0.0.0", counts },
});

/**
 * 导入确认框里那句「包里：…」的口径（HIB：点确认之前看不出包里有多少任务）。
 *
 * 为什么值得单测：这是一句拼出来的话，而拼错的方向只有用户看得见——
 * 少报一项（上一轮的现实）会让一个带着几十条任务的包看起来"只有聊天记录"，
 * 多报一项（零产物也写"0 个产物"）会让用户以为漏导了文件。
 * 组件测试要 window.hibot 与桥，这句却是个纯函数，直接调它就够。
 */
describe("describeBundle", () => {
  it("任务、步骤、产物都报出来（与 importSummary 同一套说法）", () => {
    const described = describeBundle(
      bundle({ bots: 1, sessions: 2, messages: 5, taskRuns: 3, taskSteps: 7, taskArtifacts: 4 }),
    );

    expect(described.error).toBeNull();
    expect(described.summary).toBe("1 个 Bot、2 个会话、5 条消息、3 条任务、7 步、4 个产物");
  });

  it("没有产物时不说「0 个产物」：那句话只会让人以为漏导了文件", () => {
    const described = describeBundle(
      // 真导出包里零任务时 counts 里这几项就是 0（见 packages/host/src/export.ts）
      bundle({ bots: 2, sessions: 0, messages: 0, taskRuns: 0, taskSteps: 0, taskArtifacts: 0 }),
    );

    expect(described.summary).toContain("2 个 Bot");
    expect(described.summary).toContain("0 条任务");
    expect(described.summary).not.toContain("个产物");
  });

  it("不是导出包时给人话，而不是一个空摘要加一堆零", () => {
    expect(describeBundle({ hello: "world" }).error).toBe("这个文件不是 HiBot 的导出包（没有 meta）。");
    expect(describeBundle(null).error).toBe("这个文件不是 HiBot 的导出包。");
    // meta 在但没有 counts：老包，摘要留空由调用方说"导入完才知道"，不能拿零冒充
    expect(describeBundle({ meta: { formatVersion: 1 } })).toEqual({ summary: "", error: null });
  });
});
/**
 * 诊断包按钮的结果那句话。
 *
 * 为什么值得单测：命中疑似密钥时宿主回 400，那句 detail 是用户唯一能照做的信息
 * （去清掉那条日志）。界面若把它换成"导出失败"，这个功能就只剩一个红点。
 */
describe("diagnosticsNote（诊断包导出结果）", () => {
  it("成功时把落盘路径说出来：用户得知道文件在哪，才能发出去", () => {
    const path = "C:\\Users\\a\\Desktop\\hibot-diag-20261127-2003.zip";

    expect(diagnosticsNote({ saved: true, path })).toEqual({
      text: `诊断包已保存到 ${path}`,
      tone: "ok",
    });
  });

  it("后端 400（命中密钥）时原文照出，不自己编一句失败", () => {
    const reason = "诊断包里有疑似密钥（logs/main.log 第 12 行），先删掉再导出。";

    expect(diagnosticsNote({ saved: false, reason })).toEqual({ text: reason, tone: "bad" });
  });

  it("用户在保存框里点了取消：不是失败，不报红字", () => {
    expect(diagnosticsNote({ saved: false })).toEqual({ text: "没有保存（保存框被取消了）。", tone: "ok" });
  });
});

describe("exportNote（导出当场就要说清带没带走图）", () => {
  it("有图时说张数", () => {
    const json = JSON.stringify({ meta: { counts: { images: 3 }, notes: [] } });
    expect(exportNote(json)).toBe("（含 3 张图片）");
  });

  it("有跳过时把与图有关的那句也带上（否则他要等换机器才发现）", () => {
    const json = JSON.stringify({
      meta: { counts: { images: 1 }, notes: ["有 1 张图没有随包导出：单张超过 8MB。", "2 条用量记录没搬"] },
    });
    expect(exportNote(json)).toContain("含 1 张图片");
    expect(exportNote(json)).toContain("单张超过 8MB");
    expect(exportNote(json)).not.toContain("用量");
  });

  it("没有图、没有相关说明时一个字都不加", () => {
    expect(exportNote(JSON.stringify({ meta: { counts: {} } }))).toBe("");
    expect(exportNote(JSON.stringify({ meta: { notes: ["别的表的跳过原因"] } }))).toBe("");
    expect(exportNote("{坏 JSON")).toBe("");
  });
});
