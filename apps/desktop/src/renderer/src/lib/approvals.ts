import type { ApprovalSummary } from "@hibot/protocol";

/**
 * 「已处理」列表的状态文案与时间格式。
 *
 * 抽成纯函数不是为了好看：同一套文案同时出现在徽标、页签数字和（将来可能的）筛选里，
 * 各写一遍必然有一处先漂；这里改词只用改一行，测试也钉得住。
 */

/**
 * 已处理 = 终态。
 *
 * pending 与 suspended 都还在等用户动手，不属于历史（宿主那边也只会返回终态）：
 * 前者是"回合还活着在等你"，后者是"回合挂起了在等你"，对用户是同一件事。
 */
export type DecidedStatus = Exclude<ApprovalSummary["status"], "pending" | "suspended">;

const STATUS_LABEL: Record<DecidedStatus, string> = {
  // 用词跟着用户点过的按钮走：「允许这一次」→「已允许一次」，不要换成"通过"
  approved_once: "已允许一次",
  approved_task: "本任务内已允许",
  approved_always: "已允许并记住",
  denied: "已拒绝",
  // 超时不是用户拒绝的，文案必须区分开，否则用户会以为自己拒过
  expired: "已超时",
  // 用户批准过，但执行前的复核没过——两件事都得写出来。
  // 只写「复核未通过」会让人以为自己没批过，只写「已批准」就是在骗人（批次 A2）
  revoked: "已批准 · 复核未通过",
};

/**
 * 徽标的语气。允许过 = 已经过去了（绿），拒绝 = 红线（红），超时 = 没等到人（警示黄）。
 * 和审批卡、工具卡复用同一套语义色，用户不用为"颜色是什么意思"再学一遍。
 */
export type StatusTone = "ok" | "bad" | "warn";

const STATUS_TONE: Record<DecidedStatus, StatusTone> = {
  approved_once: "ok",
  approved_task: "ok",
  approved_always: "ok",
  denied: "bad",
  expired: "warn",
  // 不能是绿：绿色的「已批准」正是要修的那个谎。它也不是拒绝——用户批了，是环境变了
  revoked: "warn",
};

export function approvalStatusLabel(status: DecidedStatus): string {
  return STATUS_LABEL[status];
}

export function approvalStatusTone(status: DecidedStatus): StatusTone {
  return STATUS_TONE[status];
}

/**
 * 类型守卫而不是在调用处写 `status !== "pending"` 再断言：
 * 断言会把"宿主不该返回待处理"这件事变成无声的假设，这里至少有个具名检查点。
 */
export function isDecided(status: ApprovalSummary["status"]): status is DecidedStatus {
  return status !== "pending" && status !== "suspended";
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * 已处理时间给绝对时间，不是"3 天前"。
 *
 * 翻历史是在对账（"上周它到底想删我什么"），"11月13日 10:12"能直接和记忆对上；
 * 相对时间在这里反而要用户自己换算。同年省掉年份，列表才不啰嗦。
 */
export function formatDecidedAt(at: number | null, now: number): string {
  if (at === null) return "时间未知";
  const d = new Date(at);
  const stamp = `${d.getMonth() + 1}月${d.getDate()}日 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return d.getFullYear() === new Date(now).getFullYear() ? stamp : `${d.getFullYear()}年${stamp}`;
}
