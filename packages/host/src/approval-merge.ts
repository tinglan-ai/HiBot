import type { ApprovalRow, ApprovalStatus } from "@hibot/store";

/**
 * 「同一条命令被问两遍」的合并判定。
 *
 * 群聊里两只 Bot 各跑一个回合，撞上同一个操作（比如都要删 build）时会各自挂一张卡。
 * 用户点两次允许，第二次没有任何新信息——纯噪声，还容易被"快点过去"点成误批。
 *
 * 这里只回答一个问题：**刚才那个结论，还应该落到哪几条仍挂着的审批上**。
 * 落库、唤醒等待的回合、续跑断点都不在这里（它们是 app.ts 的接线），本模块保持纯函数，
 * 判定错了单测能直接照出来。也绝不写 grants：那是"记住授权"，属于权限模型的红线，
 * 和"这次一起算"是两件不同的事，混起来就是把一次性同意升级成永久放行。
 */

/**
 * 参与判定的字段。
 *
 * 用 Pick 而不是整个 ApprovalRow：repo 查出来的行能直接传进来，单测也不必凑齐十几个字段，
 * 判定到底依赖什么也一目了然。
 *
 * fingerprint 是落库时算好的那个键（@hibot/tools 的 fingerprint：工具名 + 规范化参数），
 * "是不是同一件事"的定义只有这一份——撤销授权也按它定位。合并判定**只读这一列**，
 * 不重算、也不比 argsRaw 原文：自己再算一遍就多出第二套「同一件事」，
 * 规则一改就会漂成"两张看着一样的卡不合并"，或者"授权撤销了却仍被认成同一次"。
 */
export type MergeableApproval = Pick<
  ApprovalRow,
  "id" | "sessionId" | "status" | "fingerprint" | "expiresAt"
>;

/**
 * 还能被合并掉的状态：pending（回合活着、正等用户点头）与 suspended（回合挂在断点上等这个决定）。
 *
 * suspended 必须算进来：进程重启后两边都还停着，用户点一次却只放行一条，
 * 另一条会在界面上继续要求同一个操作。
 */
const OPEN_STATUSES: ReadonlySet<ApprovalStatus> = new Set(["pending", "suspended"]);

/**
 * 刚被决定的这条审批，应当连带按同一结论处理的其余审批 id（按传入顺序返回）。
 *
 * 三个限定条件，每一条都是红线：
 *
 * - **同一个会话**：一次审批的结论只属于这一次对话。串到别的会话，等于用户在 A 对话里
 *   对某条命令点的头，替 B 对话里另一只 Bot 放行了同样的操作——而 B 那张卡他根本没看见。
 *   跨会话共享的是 grants（"记住这段授权"，有清单可见、可撤销）；这里是"这一次一起算"，
 *   不能借用授权的方便。
 * - **同一批挂起**：只看调用这一刻还是 pending/suspended、且没过期的行。终态的行是既成事实，
 *   改它就是伪造历史；"决定之后才冒出来的同指纹审批"更不能碰——那等于把一次性的
 *   "这次允许"升级成永久放行，直接破坏权限模型。所以只认传进来的这份列表，不重新查库。
 * - **同一个指纹**：工具名 + 规范化参数相同（键序、空白、路径大小写都不影响），
 *   不是参数原文相同——模型两次给的 JSON 键序不一样是常态，比原文会漏合并。
 *
 * 结论（批准 / 拒绝）不参与判定：拒绝同样要连带。否则用户点了"不允许"，
 * 另一只 Bot 的同一条命令还得再拒一遍，甚至可能被后面那张卡误批。
 *
 * now 只为单测可控：过期口径与库里的 expireStale 一致（expires_at <= now 即过期）。
 */
export function mergeableApprovalIds(
  decided: MergeableApproval,
  pending: readonly MergeableApproval[],
  now: number = Date.now(),
): string[] {
  return pending
    .filter(
      (row) =>
        // 调用方拿的可能是决定前的快照，这条在里面还是 pending：不能让它自己连带自己
        row.id !== decided.id &&
        row.sessionId === decided.sessionId &&
        OPEN_STATUSES.has(row.status) &&
        row.expiresAt > now &&
        row.fingerprint === decided.fingerprint,
    )
    .map((row) => row.id);
}
