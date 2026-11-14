/**
 * 截断工具输出。
 *
 * 头尾都留：错误信息常在末尾（堆栈最后一行才是原因），头部的上下文也要给模型。
 * 头 70% / 尾 30%——头比尾重要，但尾不能丢。
 */
export function truncateOutput(
  text: string,
  maxChars: number,
): { content: string; truncated: boolean; totalChars: number } {
  const totalChars = text.length;
  if (totalChars <= maxChars) return { content: text, truncated: false, totalChars };

  const headLen = Math.floor(maxChars * 0.7);
  const tailLen = maxChars - headLen;
  const omitted = totalChars - headLen - tailLen;
  const content =
    text.slice(0, headLen) +
    `\n\n…（省略 ${omitted} 个字符）…\n\n` +
    text.slice(totalChars - tailLen);

  return { content, truncated: true, totalChars };
}
