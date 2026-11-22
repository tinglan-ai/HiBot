import { useState } from "react";
import type { ApprovalSummary } from "@hibot/protocol";
import { ApprovalFacts, ApprovalGlyph } from "./approval-card.js";
import { batchLabel } from "../lib/batch.js";

/**
 * 合并卡：同一会话里连着来的同类审批，合成一张答复（HIB-119 剩余）。
 *
 * 为什么只在审批中心出现：会话底部那张卡由 App 一张 ApprovalView 一个实例地渲染
 * （App.tsx 里的 state.approvals.map），合并需要"整串列表"的视野，只有面板手里有。
 *
 * 三条硬约束：
 * 1. 不给「全部记住」——批量记住等于一次放弃三次确认，和审批疲劳的对策正好相反。
 * 2. 逐条发请求，不伪造"全部成功"：每一条走同一条 onDecide，失败的会留在列表里。
 * 3. 每条仍然能单独决策：批量是省事，不是替用户拍板。
 */
export function ApprovalStack({
  approvals,
  onDecide,
}: {
  approvals: readonly ApprovalSummary[];
  onDecide: (id: string, decision: "once" | "always" | "deny") => void;
}): React.JSX.Element {
  /**
   * 批量按钮点过一次后置上条数。
   *
   * 不用"提交中"这种需要知道请求什么时候回来的状态：onDecide 是 App 那边的
   * 即发即忘入口，面板拿不到每条的结果。所以这里只做一件确定的事——
   * 同一张卡不再被点第二次（否则第二次必然是一串 409）。
   */
  const [fired, setFired] = useState<number | null>(null);
  const first = approvals[0];

  const decideAll = (decision: "once" | "deny"): void => {
    setFired(approvals.length);
    // 逐条发：任何一条失败都只影响它自己，另外几条该生效的照样生效
    for (const item of approvals) onDecide(item.id, decision);
  };

  return (
    <div
      className={`approval approval--embedded approval--stack${first?.highRisk === true ? " approval--high" : ""}`}
      data-testid="approval-stack"
    >
      <div className="approval__head">
        <span className="approval__dot" aria-hidden="true">
          <ApprovalGlyph />
        </span>
        需要你确认
        <span className="approval__status">待处理</span>
      </div>
      <div className="approval__desc" data-testid="approval-stack-label">
        {batchLabel(approvals)}
      </div>
      <div className="approval__reason">
        连着来了 {approvals.length} 次同类操作，可以一起答复；也可以展开后只处理其中几条。
      </div>
      {/* 影响面复用单张卡那一份实现：同一句后果不该在两个组件里各写一遍，迟早会漂 */}
      {first === undefined ? null : (
        <ApprovalFacts
          approval={{ impact: first.impact, highRisk: first.highRisk, targetPath: null }}
          testIdPrefix="approval-stack"
        />
      )}
      {/*
        默认展开：这张卡会一次动三条路径，"哪些路径"就是用户点允许前唯一要看的东西。
        藏起来省一行高，换来"盲点全部允许"，不划算。
      */}
      <details className="approval-stack__items" open>
        <summary>各自的目标路径（{approvals.length}）</summary>
        <ul className="approval-stack__list">
          {approvals.map((item) => (
            <li className="approval-stack__row" data-testid="approval-stack-row" key={item.id}>
              <code className="approval-stack__path" data-testid="approval-stack-target">
                {item.targetPath ?? item.description}
              </code>
              <span className="approval-stack__row-actions">
                <button
                  type="button"
                  className="btn btn--text btn--danger btn--sm"
                  data-testid="approval-stack-deny"
                  onClick={() => onDecide(item.id, "deny")}
                >
                  拒绝这条
                </button>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  data-testid="approval-stack-allow"
                  onClick={() => onDecide(item.id, "once")}
                >
                  只允许这条
                </button>
              </span>
            </li>
          ))}
        </ul>
      </details>
      <div className="approval__actions">
        {/* 和单张卡同一个顺序：拒绝（文字）在前，允许这一次（实心）在最后 */}
        <button
          className="btn btn--text btn--danger"
          data-testid="approval-stack-deny-all"
          disabled={fired !== null}
          onClick={() => decideAll("deny")}
        >
          全部拒绝
        </button>
        <button
          className="btn"
          data-testid="approval-stack-allow-all"
          disabled={fired !== null}
          onClick={() => decideAll("once")}
        >
          全部允许一次
        </button>
      </div>
      {fired === null ? null : (
        <p className="approval-stack__note" role="status" data-testid="approval-stack-note">
          已逐条提交 {fired} 条。还留在这里的说明没提交成功，可以逐条再点一次。
        </p>
      )}
    </div>
  );
}
