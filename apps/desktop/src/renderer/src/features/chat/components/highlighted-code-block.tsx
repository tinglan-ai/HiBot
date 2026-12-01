import { useState } from "react";
import { CodeBlockHeader } from "../../../components/code-block-header.js";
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
      <CodeBlockHeader
        language={block.lang ?? "代码"}
        settled={block.settled}
        copyLabel={copyState === "copied" ? "已复制" : copyState === "failed" ? "复制失败" : "复制"}
        onCopy={copy}
      />
      <pre><code>{tokens.map((token, index) =>
        token.kind === "plain" ? token.value : <span className={`syntax-part syntax-part--${token.kind}`} key={index}>{token.value}</span>,
      )}</code></pre>
    </div>
  );
}
