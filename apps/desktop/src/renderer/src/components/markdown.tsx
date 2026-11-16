/**
 * Markdown 渲染。
 *
 * 只做"把 lib/markdown.ts 解析出的 Block[] 映射成元素树"这一件事，解析逻辑不在这里。
 * 不用 dangerouslySetInnerHTML：正文来自模型，任何一段 HTML 字符串都可能带着
 * <img onerror> 这种东西，元素树是唯一能保证"文本永远只是文本"的渲染方式。
 *
 * 契约（调用方依赖，勿改）：
 * - 纯文本段落必须是**一个文本节点**，不要为了统一把每行拆成独立元素，
 *   否则读屏和 E2E 的整句匹配都会碎掉；
 * - 未闭合的代码围栏在流式中照样按代码块渲染，闭合前后 DOM 形态不变（高度不跳）；
 * - className 挂在根元素上，调用方用它继承气泡的排版（如 .msg__text）。
 */

import { useMemo, useState, type ReactNode } from "react";
import { copyText } from "../lib/clipboard.js";
import { parseBlocks, type Block, type Inline, type ListBlock } from "../lib/markdown.js";

export interface MarkdownProps {
  text: string;
  /** 正在流式输出：未闭合的代码围栏要按"还没定稿"处理，不能闪烁 */
  streaming?: boolean;
  className?: string;
}

export function Markdown({ text, streaming = false, className }: MarkdownProps): React.JSX.Element {
  // 流式时 text 每帧都变，这里只是挡住"父组件因别的原因重渲染"时的重复解析；
  // 真正让长回复撑得住的是解析本身是线性的（见 lib/markdown.ts 顶部）
  const blocks = useMemo(() => parseBlocks(text, { streaming }), [text, streaming]);
  return <div className={className}>{blocks.map((block, index) => renderBlock(block, index))}</div>;
}

function renderBlock(block: Block, key: number): React.JSX.Element {
  switch (block.type) {
    case "paragraph":
      return <p key={key}>{renderInline(block.children)}</p>;
    case "heading": {
      // 消息里不给 h1：一个会话里出现页面级标题时，读屏的标题导航会失真
      const Heading = block.level === 2 ? "h2" : block.level === 3 ? "h3" : "h4";
      return <Heading key={key}>{renderInline(block.children)}</Heading>;
    }
    case "code":
      return <CodeBlock key={key} block={block} />;
    case "list":
      return renderList(block, key);
    case "quote":
      return <blockquote key={key}>{block.children.map((child, index) => renderBlock(child, index))}</blockquote>;
    case "hr":
      return <hr key={key} />;
    case "table":
      return (
        <div className="md-table" key={key}>
          <table>
            <thead>
              <tr>
                {block.head.map((cell, index) => (
                  <th key={index} scope="col">
                    {renderInline(cell)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, cellIndex) => (
                    <td key={cellIndex}>{renderInline(cell)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

function renderList(block: ListBlock, key: number): React.JSX.Element {
  const items = block.items.map((item, index) => (
    <li key={index}>
      {renderInline(item.children)}
      {item.nested === null ? null : renderList(item.nested, index)}
    </li>
  ));
  return block.ordered ? (
    <ol key={key} start={block.start}>
      {items}
    </ol>
  ) : (
    <ul key={key}>{items}</ul>
  );
}

function renderInline(nodes: Inline[]): ReactNode[] {
  return nodes.map((node, index) => {
    switch (node.type) {
      case "text":
        return node.text;
      case "code":
        return <code key={index}>{node.text}</code>;
      case "strong":
        return <strong key={index}>{renderInline(node.children)}</strong>;
      case "em":
        return <em key={index}>{renderInline(node.children)}</em>;
      case "del":
        return <del key={index}>{renderInline(node.children)}</del>;
      case "link":
        return (
          // target/rel 必须显式给：外链在 Electron 里默认会在同一个 webContents 打开，
          // noreferrer 顺带挡住 Referer 泄漏
          <a key={index} href={node.href} target="_blank" rel="noreferrer noopener">
            {renderInline(node.children)}
          </a>
        );
    }
  });
}

function CodeBlock({ block }: { block: Extract<Block, { type: "code" }> }): React.JSX.Element {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const copy = (): void => {
    void copyText(block.code).then((ok) => setCopyState(ok ? "copied" : "failed"));
  };
  return (
    <div className="md-code">
      {/* 标题行一直存在（哪怕只有语言名）：流式中围栏闭合那一刻只是多出「复制」，
          不会凭空长出一行，代码块高度不跳 */}
      <div className="md-code__bar">
        <span className="md-code__lang">{block.lang ?? "代码"}</span>
        {/* 没定稿的代码块不给复制：复制半截代码没有用，用户还以为自己拿到了全文 */}
        {block.settled ? (
          <button type="button" className="md-code__copy" onClick={copy}>
            {copyState === "copied" ? "已复制" : copyState === "failed" ? "复制失败" : "复制"}
          </button>
        ) : null}
      </div>
      {/* pre 里不能有换行和缩进：white-space: pre 会把它原样显示成空行 */}
      <pre><code>{block.code}</code></pre>
    </div>
  );
}
