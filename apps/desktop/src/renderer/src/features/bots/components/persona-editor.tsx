import { useMemo, useState } from "react";
import { personaSummary } from "../../../lib/agents.js";
import { errorText } from "../../../lib/error.js";
import {
  formatPersona,
  isPersonaDirty,
  parsePersona,
  personaDiff,
  PERSONA_SECTIONS,
  type PersonaForm,
} from "../../../lib/persona.js";
import "./persona-editor.css";

/** 两个 diff 区块同一套渲染：只列改动行，整篇贴出来用户还得自己找哪一行变了 */
function renderDiff(before: string, after: string): React.JSX.Element {
  return (
    <ul>
      {personaDiff(before, after)
        .filter((line) => line.kind !== "same")
        .map((line, index) => (
          <li key={`${line.kind}-${index}`} className={`persona-diff-line persona-diff-line--${line.kind}`}>
            <span aria-hidden="true">{line.kind === "add" ? "+" : "−"}</span>
            {line.text}
          </li>
        ))}
    </ul>
  );
}

/**
 * 人格编辑器：说话式 / 表单式 / Markdown 三个视图编辑同一份数据。
 *
 * 文档定的默认是"说话式"：大多数用户没有能力直接写好一段人格，
 * 但都会说"别那么客套"。说话式只负责生成草稿，真正写进 Bot 仍要经过保存：
 * 模型改的东西是建议，不是用户授权过的改动。
 *
 * 为什么还要表单式：人格是一段自由文本，用户面对空白大框不知道该写什么，
 * 于是要么不写、要么抄模板。四个有名字的框把"该想什么"变成填空。
 * 代价是文本必须能被拆成四段——拆不出来的部分原样留在 extra 里，一个字都不丢。
 */
export function PersonaEditor({
  value,
  baseline,
  onChange,
  onRewrite,
}: {
  value: string;
  /** 打开弹层时的人格：用来回答"我到底改了什么" */
  baseline?: string;
  onChange: (next: string) => void;
  /** 让模型按一句要求改写一份草稿。缺省时说话式不出现（纯前端测试等场景） */
  onRewrite?: (instruction: string) => Promise<string>;
}): React.JSX.Element {
  /**
   * 默认停在说话式。
   *
   * 没有 onRewrite 时退回原始 Markdown：没有改写能力的说话式只剩一个按不动的输入框，
   * 那比多一次点击更让人困惑。
   */
  const [view, setView] = useState<"chat" | "form" | "markdown">(onRewrite === undefined ? "markdown" : "chat");

  /** 用户那句"更简洁一点"。按 Enter 也能提交——这是输入框，不是一段要保存的正文 */
  const [instruction, setInstruction] = useState("");
  const [rewriting, setRewriting] = useState(false);
  /** 改写失败的内联提示。role=alert，读屏用户能听到 */
  const [rewriteError, setRewriteError] = useState<string | null>(null);
  /** 改写出来的草稿；null = 还没有。不能直接写进 value：用户点「用这一版」之前它只是建议 */
  const [proposal, setProposal] = useState<string | null>(null);
  /** "改完和现在差不多" / "已替换草稿" 这类一次性提示 */
  const [rewriteNote, setRewriteNote] = useState<string | null>(null);

  /**
   * 解析结果按 value 缓存。
   *
   * 不在每次渲染时重算：用户每敲一个字都会走到这里，而 parsePersona 是逐行扫的。
   * 依赖 value 而不是空数组，是因为人格会被外部改（回滚、点模板），那时必须重新拆。
   */
  const parsed = useMemo(() => parsePersona(value), [value]);

  /**
   * diff 的基准也要先规范化。
   *
   * 直接拿原始文本比会把"从 Markdown 切到分项视图"本身算成改动：
   * 老人格没有四个标题，一进表单就被补上标题，diff 里会冒出四条 +，
   * 用户根本没改那些行。比较两个规范化后的文本，剩下的才是他真正改的。
   */
  const baselineNormalized = useMemo(() => {
    if (baseline === undefined) return undefined;
    const source = parsePersona(baseline);
    return formatPersona(source.form, source.extra);
  }, [baseline]);

  /**
   * 改一个字段就整篇重新拼一遍。
   *
   * 只替换那一段、其余保留原文的做法更"省"，但那样同一份数据会有两个真相来源：
   * 原文里那一段的写法（缩进、空行）与表单里的值会慢慢分叉。整篇重拼只有一条路径。
   */
  const update = (key: keyof PersonaForm, text: string): void => {
    onChange(formatPersona({ ...parsed.form, [key]: text }, parsed.extra));
  };

  async function askRewrite(): Promise<void> {
    if (onRewrite === undefined || rewriting) return;
    const text = instruction.trim();
    if (text === "") return;
    setRewriting(true);
    setRewriteError(null);
    setRewriteNote(null);
    // 上一次的提案先撤掉：用户已经换了要求，旧 diff 再摆着只会让人对错版
    setProposal(null);
    try {
      const next = await onRewrite(text);
      // 改完和现在一样就不弹 diff：一份没有改动的对比，只会让用户怀疑自己是不是看漏了
      if (!isPersonaDirty(value, next)) {
        setRewriteNote("改完和现在差不多。");
        return;
      }
      setProposal(next);
    } catch (error) {
      setRewriteError(errorText(error));
    } finally {
      setRewriting(false);
    }
  }

  function applyProposal(): void {
    if (proposal === null) return;
    // 只换草稿：保存按钮仍要用户自己点，模型不能替他落库
    onChange(proposal);
    setProposal(null);
    setRewriteNote("已替换草稿，记得点保存。");
  }

  return (
    <div className="persona-editor" data-testid="persona-editor">
      <div className="persona-editor__views" role="tablist" aria-label="人格编辑方式">
        {onRewrite === undefined ? null : (
          <button
            type="button"
            role="tab"
            aria-selected={view === "chat"}
            className={`btn btn--ghost btn--sm${view === "chat" ? " btn--on" : ""}`}
            onClick={() => setView("chat")}
            data-testid="persona-view-chat"
          >
            说话式
          </button>
        )}
        <button
          type="button"
          role="tab"
          aria-selected={view === "form"}
          className={`btn btn--ghost btn--sm${view === "form" ? " btn--on" : ""}`}
          onClick={() => setView("form")}
          data-testid="persona-view-form"
        >
          分项填写
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === "markdown"}
          className={`btn btn--ghost btn--sm${view === "markdown" ? " btn--on" : ""}`}
          onClick={() => setView("markdown")}
          data-testid="persona-view-markdown"
        >
          原始 Markdown
        </button>
      </div>

      {view === "chat" ? (
        <div className="persona-editor__chat">
          {/* 先让用户确认"改的是哪份人格"：弹层里可能刚点过模板，摘要就是唯一的确认点 */}
          <p className="persona-editor__summary" data-testid="persona-summary">
            {personaSummary(value)}
          </p>
          <div className="persona-editor__ask">
            <input
              className="settings__input"
              maxLength={500}
              placeholder="更简洁一点，不要说套话"
              value={instruction}
              disabled={rewriting}
              onChange={(event) => setInstruction(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                // 这里在弹层的 <form> 里：不拦下回车，用户会顺手把整个 Bot 提交了
                event.preventDefault();
                void askRewrite();
              }}
              data-testid="persona-instruction"
            />
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => void askRewrite()}
              disabled={rewriting || instruction.trim() === ""}
              data-testid="persona-rewrite"
            >
              {rewriting ? "改写中…" : "帮我改"}
            </button>
          </div>

          {rewriteError === null ? null : (
            <div className="settings__status settings__status--bad" role="alert" data-testid="persona-rewrite-error">
              {rewriteError}
            </div>
          )}
          {rewriteNote === null ? null : (
            <p className="persona-editor__note" role="status" data-testid="persona-rewrite-note">
              {rewriteNote}
            </p>
          )}

          {/*
            「看看改了什么」：提案还没被采纳，所以不写进 value、也不触发保存。
            用这一版 = 换成草稿；取消 = 丢掉提案，原人格一个字都不动。
          */}
          {proposal === null ? null : (
            <div className="persona-editor__diff" data-testid="persona-rewrite-diff">
              <span className="persona-editor__diff-title">看看改了什么</span>
              {renderDiff(value, proposal)}
              <div className="persona-editor__proposal-actions">
                <button type="button" className="btn btn--sm" onClick={applyProposal} data-testid="persona-rewrite-accept">
                  用这一版
                </button>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => {
                    setProposal(null);
                    setRewriteNote(null);
                  }}
                  data-testid="persona-rewrite-cancel"
                >
                  取消
                </button>
              </div>
            </div>
          )}
        </div>
      ) : view === "form" ? (
        <div className="persona-editor__fields">
          {PERSONA_SECTIONS.map((section) => (
            <label className="settings__field" key={section.key}>
              <span className="settings__label">{section.label}</span>
              <textarea
                className="settings__input settings__textarea"
                rows={2}
                placeholder={section.hint}
                value={parsed.form[section.key]}
                onChange={(event) => update(section.key, event.target.value)}
                data-testid={`persona-field-${section.key}`}
              />
            </label>
          ))}
          {parsed.extra.trim() === "" ? null : (
            /*
             * 拆不进四段的内容原样留着，并且要说清楚"它还在"：
             * 不显示的话，用户切到表单视图看不到自己写的那段，会以为被删了。
             */
            <details className="persona-editor__extra" data-testid="persona-extra">
              <summary>还有一段没能归类的内容（保存时原样保留）</summary>
              <pre>{parsed.extra}</pre>
            </details>
          )}
        </div>
      ) : (
        <textarea
          className="settings__input settings__textarea"
          rows={8}
          placeholder="它该怎么说话、负责什么。例如：先给结论再给理由；改代码前先读现有实现；查不到就直说不知道。"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          // 外层的"人格"是 span 不是 label：读屏到这里只会念"编辑框"，得自己给名字
          aria-label="人格 Markdown"
          data-testid="bot-persona"
        />
      )}

      {/*
        "看看改了什么"：文档要求改完能看 diff。
        只在真的改过时出现——没改却摆一个空面板，用户会以为哪里坏了。
      */}
      {baselineNormalized !== undefined && isPersonaDirty(baselineNormalized, value) ? (
        <details className="persona-editor__diff" data-testid="persona-diff">
          <summary>看看改了什么</summary>
          {renderDiff(baselineNormalized, value)}
        </details>
      ) : null}
    </div>
  );
}
