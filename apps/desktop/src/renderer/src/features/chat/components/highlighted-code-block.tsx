import { useState } from "react";
import type { Block } from "../../../lib/markdown.js";
import { copyText } from "../../../lib/clipboard.js";
import { highlightCode } from "../../../lib/code-highlight.js";

export function HighlightedCodeBlock({ block }: { block: Extract<Block, { type: "code" }> }): React.JSX.Element {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const copy = (): void => {
    void copyText(block.code).then((ok) => setCopyState(ok ? "copied" : "failed"));
  };
  const tokens = highlightCode(block.code, block.lang ?? null);
  return (
    <div className="md-code" data-highlighted="true">
      <div className="md-code__bar">
        <span className="md-code__lang">{block.lang ?? "代码"}</span>
        {block.settled ? (
          <button type="button" className="md-code__copy" onClick={copy}>
            {copyState === "copied" ? "已复制" : copyState === "failed" ? "复制失败" : "复制"}
          </button>
        ) : null}
      </div>
      <pre><code>{tokens.map((token, index) =>
        token.kind === "plain" ? token.value : <span className={`syntax-part syntax-part--${token.kind}`} key={index}>{token.value}</span>,
      )}</code></pre>
    </div>
  );
}
