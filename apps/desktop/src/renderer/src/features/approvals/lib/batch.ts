import type { ApprovalSummary } from "@hibot/protocol";
// 值走 /pure 子路径：主入口带 zod，渲染器只要 import 一个值就会把 50KB 的 zod 拉进首屏
import { UNKNOWN_TOOL_NOUN, toolNoun as protocolToolNoun } from "@hibot/protocol/pure";

/**
 * 待办列表里的「同类连续审批」合并（HIB-119 剩余）。
 *
 * 为什么合并：三个同类的删除请求排下来，用户要逐张读、逐张点三次同意——
 * 每一次点击都只换来"又一张一样的卡"，久了就会开始盲点。合并卡把"读三遍、点三下"
 * 变成"读一遍、点一下"，但**不减少信息**：哪几条、各自的路径，展开都在。
 *
 * 为什么门槛是 3：两条合并省不下什么，反而多一层展开；三条起才明显减轻负担。
 *
 * 为什么不做"全部记住"：批量记住等于一次放弃三次确认，与审批疲劳的对策
 * （《10-架构/04》§4.3）正好相反——疲劳要靠"少点几下"解决，不能靠"降低确认次数"。
 */

/** 至少几条同类审批才值得合并。2 条合并反而更难读：还要多一次展开才看得到它们。 */
export const MIN_BATCH_SIZE = 3;

/**
 * 一组待办。single 是原样的单张卡，batch 是合并卡。
 *
 * 用联合类型而不是"永远返回数组 + 长度判断"：合并卡和单张卡的渲染完全不同，
 * 让调用方在类型上就被迫分开写，就不会出现"batch 却只渲染了一张"这种半吊子状态。
 */
export type ApprovalGroup =
  | { kind: "single"; approval: ApprovalSummary }
  | { kind: "batch"; approvals: ApprovalSummary[] };

/**
 * 把待办按"同一会话 + 同一个工具 + 同样的风险等级"的**连续段**合并。
 *
 * 必须连续：中间夹着一条别的东西还硬合并，就会把"用户刚才看到的那三条"和
 * "现在列表里的三条"对不上——列表顺序是用户理解这张卡的唯一线索。
 *
 * 必须同一会话：不同会话的审批动的是不同上下文（甚至不同工作区），
 * 合成一次答复等于替另一个对话做决定。
 *
 * 风险等级也要一致：高风险红条是这批卡的主要信息，混进去一条普通的就没法标了。
 */
export function groupApprovals(list: readonly ApprovalSummary[]): ApprovalGroup[] {
  const groups: ApprovalGroup[] = [];
  let run: ApprovalSummary[] = [];

  const flush = (): void => {
    if (run.length >= MIN_BATCH_SIZE) {
      groups.push({ kind: "batch", approvals: run });
    } else {
      // 凑不够就不合并：一张一张给，和以前完全一样
      for (const approval of run) groups.push({ kind: "single", approval });
    }
    run = [];
  };

  for (const item of list) {
    const previous = run.at(-1);
    if (previous !== undefined && !sameKind(previous, item)) flush();
    run.push(item);
  }
  flush();
  return groups;
}

function sameKind(a: ApprovalSummary, b: ApprovalSummary): boolean {
  return a.sessionId === b.sessionId && a.toolName === b.toolName && a.highRisk === b.highRisk;
}

/** 合并卡的标题。数量放在前面，扫一眼就知道这卡里有几条。 */
export function batchLabel(approvals: readonly ApprovalSummary[]): string {
  const first = approvals[0];
  const noun = first === undefined ? UNKNOWN_TOOL_NOUN : toolNoun(first);
  return `${approvals.length} 个同类操作 · ${noun}`;
}

/**
 * 合并卡里的类别词。
 *
 * 已知工具的名词只有一份，在 protocol（toolNoun）：审批卡、工具卡、合并卡说的是同一批工具，
 * 三处各存一份词表就是三处会慢慢漂开的地方。这里只剩"没登记的工具"的兜底——
 * 新工具、MCP 工具没有名词可查，退回描述前缀（「运行命令：rmdir /s /q build」→「运行命令」）。
 * 认不出前缀就退回工具名本身，绝不编一个可能说错的动词：标题说错话比说得难懂更糟。
 */
function toolNoun(item: ApprovalSummary): string {
  const known = protocolToolNoun(item.toolName);
  // 等于兜底词就是"没查到"：这时候才轮到描述前缀那条老路
  if (known !== UNKNOWN_TOOL_NOUN) return known;
  const prefix = item.description.split("：")[0] ?? "";
  const trimmed = prefix.trim();
  return trimmed === "" || trimmed === item.description ? item.toolName : trimmed;
}
