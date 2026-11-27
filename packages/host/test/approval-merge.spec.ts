import type { ApprovalStatus } from "@hibot/store";
import { fingerprint } from "@hibot/tools";
import { describe, expect, it } from "vitest";
import { mergeableApprovalIds, type MergeableApproval } from "../src/approval-merge.js";

/** 固定"现在"：过期口径与库里的 expireStale 相同（expires_at <= now 即过期） */
const NOW = 1_700_000_000_000;
const TTL = 60_000;
const DELETE_BUILD = { path: "build" };

/**
 * 造一条待决审批。
 *
 * fingerprint 一律用 @hibot/tools 的 fingerprint 现算，与 turn.ts 落库时同一套算法
 * （argsRaw = JSON.stringify(参数)，fingerprint = fingerprint(工具名, 参数)）。
 * 这里要测的正是"库里那个键对不对得上"，手填一个假值等于把被测逻辑绕过去。
 */
function row(over: Partial<MergeableApproval> & { id: string }): MergeableApproval {
  return {
    sessionId: "s1",
    status: "pending",
    fingerprint: fingerprint("delete_path", DELETE_BUILD),
    expiresAt: NOW + TTL,
    ...over,
  };
}

function decidedRow(over: Partial<MergeableApproval> & { id: string }): MergeableApproval {
  return row({ status: "approved_once", ...over });
}

describe("同指纹审批的连带处理", () => {
  it("同一会话里同一件事只问一次：其余挂起的同指纹审批一起结", () => {
    const decided = decidedRow({ id: "a1" });
    const ids = mergeableApprovalIds(
      decided,
      [
        // 调用方拿的可能是决定之前的快照，这条仍是 pending：不能把自己连带回来
        row({ id: "a1" }),
        row({ id: "a2" }),
        // 重启后挂着等这个决定的那条也是同一批
        row({ id: "a3", status: "suspended" }),
      ],
      NOW,
    );

    expect(ids).toEqual(["a2", "a3"]);
  });

  it("不同会话的同指纹审批绝不连带", () => {
    const decided = decidedRow({ id: "a1", sessionId: "s1" });
    const ids = mergeableApprovalIds(
      decided,
      [
        // 同一只 Bot 在另一场对话里要删同一个文件：用户没看过那张卡
        row({ id: "b1", sessionId: "s2" }),
        row({ id: "b2", sessionId: "s2" }),
        row({ id: "a2", sessionId: "s1" }),
      ],
      NOW,
    );

    expect(ids).toEqual(["a2"]);
  });

  it("同会话但参数或工具不同不连带：那是两件事", () => {
    const decided = decidedRow({ id: "a1" });
    const ids = mergeableApprovalIds(
      decided,
      [
        row({ id: "a2", fingerprint: fingerprint("delete_path", { path: "src" }) }),
        // 前缀差不多的路径是另一个目标
        row({ id: "a3", fingerprint: fingerprint("delete_path", { path: "build/keep" }) }),
        // 参数长一个样也不合并：delete_path 与 list_dir 是两种操作，指纹里带着工具名
        row({ id: "a4", fingerprint: fingerprint("list_dir", DELETE_BUILD) }),
      ],
      NOW,
    );

    expect(ids).toEqual([]);
  });

  it("已经处理过的条目不会被再次返回", () => {
    const decided = decidedRow({ id: "a1" });
    const alreadyDone: Array<[string, ApprovalStatus]> = [
      ["done-once", "approved_once"],
      ["done-always", "approved_always"],
      ["done-deny", "denied"],
      ["done-expired", "expired"],
    ];
    const ids = mergeableApprovalIds(
      decided,
      alreadyDone.map(([id, status]) => row({ id, status })),
      NOW,
    );

    expect(ids).toEqual([]);
  });

  it("结论是拒绝时同样连带：合并只看是不是同一件事，不看结论", () => {
    // 刚被拒绝的那条也是终态，与批准走同一条连带路径。
    // 给拒绝开例外的话，用户点了不允许之后另一张卡还会再问一遍同一个操作。
    const denied = decidedRow({ id: "a1", status: "denied" });
    expect(mergeableApprovalIds(denied, [row({ id: "a2" })], NOW)).toEqual(["a2"]);

    // 换成批准，落在同一批 id 上：结论由调用方统一应用，判定本身与结论无关
    const approved = decidedRow({ id: "a1" });
    expect(mergeableApprovalIds(approved, [row({ id: "a2" })], NOW)).toEqual(["a2"]);
  });

  it("参数键顺序不同仍算同一件事：靠的是库里的指纹，不是参数原文", () => {
    // 两条来自两次模型调用：内容一样、键序不同。落库时各自算出的指纹必须相等，
    // 否则合并判定会退化成比 argsRaw 原文，这类"看着一样却不合并"的漏合并最难查。
    const ordered: unknown = JSON.parse('{"path":"build","recursive":true}');
    const reordered: unknown = JSON.parse('{"recursive":true,"path":"build"}');
    const decided = decidedRow({ id: "a1", fingerprint: fingerprint("delete_path", ordered) });
    const twin = row({ id: "a2", fingerprint: fingerprint("delete_path", reordered) });

    expect(twin.fingerprint).toBe(decided.fingerprint);
    expect(mergeableApprovalIds(decided, [twin], NOW)).toEqual(["a2"]);

    // 命令类同理：多敲的空格折掉之后是同一条命令，合并无需认识命令文本
    expect(fingerprint("run_command", { command: "rm -rf build" })).toBe(
      fingerprint("run_command", { command: "rm  -rf   build" }),
    );
  });

  it("过期的待办不连带：它已经不是「还挂着」的审批", () => {
    const decided = decidedRow({ id: "a1" });
    const ids = mergeableApprovalIds(
      decided,
      [
        row({ id: "a2", expiresAt: NOW }),
        row({ id: "a3", expiresAt: NOW - 1 }),
        row({ id: "a4", expiresAt: NOW + 1 }),
      ],
      NOW,
    );

    expect(ids).toEqual(["a4"]);
  });
});
