import { useMemo, useState } from "react";
import {
  formatPersona,
  isPersonaDirty,
  parsePersona,
  personaDiff,
  PERSONA_SECTIONS,
  type PersonaForm,
} from "../../../lib/persona.js";

/**
 * 人格编辑器：表单式 / Markdown 两个视图编辑同一份数据。
 *
 * 文档定的第三种"说话式"（说一句、模型改写）要调模型，是宿主接口的事，
 * 这一层先不假装有：两个视图已经能覆盖"改起来顺手"，第三个要等宿主开口。
 *
 * 为什么要有表单式：人格是一段自由文本，用户面对空白大框不知道该写什么，
 * 于是要么不写、要么抄模板。四个有名字的框把"该想什么"变成填空。
 * 代价是文本必须能被拆成四段——拆不出来的部分原样留在 extra 里，一个字都不丢。
 */
export function PersonaEditor({
  value,
  baseline,
  onChange,
}: {
  value: string;
  /** 打开弹层时的人格：用来回答"我到底改了什么" */
  baseline?: string;
  onChange: (next: string) => void;
}): React.JSX.Element {
  /**
   * 默认停在原始 Markdown。
   *
   * 文档里的默认是"说话式"（说一句、模型改写），那一档还没做；这里不拿表单式冒充它——
   * 表单式只能改四段，改不了人格里的自由段落，让老用户一开门就发现自己写的东西"少了"
   * 比多一次点击贵得多。想填空的人点一下就进去。
   */
  const [view, setView] = useState<"form" | "markdown">("markdown");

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

  return (
    <div className="persona-editor" data-testid="persona-editor">
      <div className="persona-editor__views" role="tablist" aria-label="人格编辑方式">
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

      {view === "form" ? (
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
          <ul>
            {personaDiff(baselineNormalized, value)
              // 只列改动行：整篇贴出来，用户还得自己找哪一行变了
              .filter((line) => line.kind !== "same")
              .map((line, index) => (
                <li key={`${line.kind}-${index}`} className={`persona-diff-line persona-diff-line--${line.kind}`}>
                  <span aria-hidden="true">{line.kind === "add" ? "+" : "−"}</span>
                  {line.text}
                </li>
              ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
