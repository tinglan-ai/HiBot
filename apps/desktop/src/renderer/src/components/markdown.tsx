/**
 * Markdown 渲染（本轮并行开发的接缝）。
 *
 * 现在是一个"原样输出"的桩：消息本来就是纯文本，先让它按纯文本渲染，
 * 真正的解析器由 markdown 渲染这一支在**同一个文件**里补齐，调用方不用改。
 *
 * 为什么先立桩而不等实现：消息气泡那一支要把 <span>{text}</span> 换成 <Markdown/>，
 * 两支并行时文件不能互相等——桩把签名定死，两边各自提交，合并时零冲突。
 *
 * 契约（实现方必须保持）：
 * - `text` 是模型产出的原始文本，可能包含未闭合的代码围栏（流式中）；
 * - 纯文本段落必须渲染成**一个文本节点**，不要为了统一把每行拆成独立元素，
 *   否则读屏和 E2E 的整句匹配都会碎掉；
 * - 不允许 dangerouslySetInnerHTML：内容来自模型，等于把 XSS 交出去；
 * - `className` 挂在根元素上，调用方用它继承气泡的排版（如 .msg__text）。
 */

export interface MarkdownProps {
  text: string;
  /** 正在流式输出：未闭合的代码围栏要按"还没定稿"处理，不能闪烁 */
  streaming?: boolean;
  className?: string;
}

export function Markdown({ text, className }: MarkdownProps): React.JSX.Element {
  // 桩：一个文本节点，语义与之前的 <span>{text}</span> 完全一致
  return <div className={className === undefined ? undefined : className}>{text}</div>;
}
