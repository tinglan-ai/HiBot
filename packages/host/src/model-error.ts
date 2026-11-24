/**
 * 网关报错 → 人话。
 *
 * 只处理一种情况：**上下文超限**（网关因为这一轮的上下文太长而拒绝请求）。
 * 这时原文是英文技术话（"maximum context length is 128000 tokens..."），
 * 用户看不懂只能来问；而唯一能解决问题的动作是"新开一段对话"，这句话模型自己不会说。
 *
 * 三条边界，都是故意的：
 * 1. **不裁剪历史**。真网关灌 36 万汉字仍然回 200，我们手上没有一份真实的 400 样本
 *    （能证明"这就是超限"的那种）。凭想象截断等于替用户删上下文，删掉的那半截
 *    往往正是他问的问题所在的上下文。所以这里只把它翻译成人话，不替用户做决定。
 * 2. **拿不准就原样返回**。宁可让用户读到一句英文，也不要瞎猜成"上下文超限"——
 *    猜错会把他引去新开对话，而他真正该做的是换模型/改参数/看一眼 401 里的密钥。
 * 3. 判定要**同时**满足两件事：状态码是客户端错误（400/413），且 detail 里
 *    长度/上下文这一类特征与越界这一类特征都在。只有其中一个（例如只说 max_tokens）
 *    不构成超限——那多半是参数写错，不是内容太长。
 */

/** 这次失败该怎么说给用户听。 */
export interface ModelErrorExplanation {
  /** 给用户看的话。判不出上下文超限时**就是原文**（一个字都不改）。 */
  message: string;
  /** 是否建议"新开一段对话"：只有判成上下文超限才为 true。 */
  suggestNewChat: boolean;
}

/** 上下文超限时给用户的下一步。必须可执行：他看完就知道点哪里。 */
const OVERFLOW_MESSAGE =
  "这段对话太长了，建议新开一段对话再问——模型一次读不完这么多内容（上下文超限）。要紧的背景在新对话里重新说一下就行。";

/**
 * 客户端错误里"内容太大"的两种状态码。
 *
 * 只看这两个：401/403/429/5xx 都不是"太长"（429 是限流，5xx 是网关自己的问题），
 * 把它们也翻成"新开对话"会让用户在做一件没用的事。
 */
const TOO_LARGE_STATUS: ReadonlySet<number> = new Set([400, 413]);

/** detail 说的是"上下文/长度"这件事 */
const CONTEXT_OR_LENGTH: readonly RegExp[] = [
  /context\s*(?:length|window|size)/iu,
  /maximum\s+context/iu,
  /too\s+(?:long|large|many)/iu,
  /reduce\s+the\s+length/iu,
  /length\s+(?:limit|exceeded|is too)/iu,
  /(?:exceed|over)\w*\s+[^.]{0,30}tokens?/iu,
  /tokens?[^.]{0,30}(?:exceed|over\s+the|limit|maximum|too\s+many)/iu,
  /(?:token|令牌)\s*(?:超|上限|限制)/iu,
  /上下文/iu,
  /长度/iu,
  /过长|太长/u,
];

/** detail 说的是"越界/到顶了" */
const LIMIT_OR_OVERFLOW: readonly RegExp[] = [
  /limit|maximum|max\b/iu,
  /exceed|overflow|too\s+(?:long|large|many)|reduce/iu,
  /上限|限制|超出|超限|超过/u,
];

/** 适配器给出的错误文本形如「模型服务返回 400：<detail>」；别的形状一律不认。 */
const STATUS_IN_TEXT = /模型服务返回\s*(\d{3})/u;

const hit = (patterns: readonly RegExp[], text: string): boolean => patterns.some((re) => re.test(text));

/**
 * 把适配器的错误文本翻成一句人话（判不出就原样返回）。
 *
 * 输入是**适配器拼好的那句话**，不是 HTTP 响应：状态码只在那句话里，单独拿 detail
 * 判不了"这是不是客户端错误"，而 500 里出现 "context length" 时该修的是网关。
 */
export function explainModelError(raw: string): ModelErrorExplanation {
  const keep = (): ModelErrorExplanation => ({ message: raw, suggestNewChat: false });

  /**
   * HTML 错误页（反向代理 502 时最常见）整页都是标签与内联样式，里面随便一个
   * `max-width` / `content-length` 都会让上面的特征词误命中。整块不认，直接原文。
   */
  if (/<html|<body|<!doctype/iu.test(raw)) return keep();

  const status = STATUS_IN_TEXT.exec(raw);
  if (status === null) return keep();
  const code = Number(status[1]);
  if (!TOO_LARGE_STATUS.has(code)) return keep();

  // detail 是状态码之后的那一段；两族特征都在才算超限，只有一族就是"别的问题"
  const detail = raw.slice(status.index + status[0].length);
  if (!hit(CONTEXT_OR_LENGTH, detail) || !hit(LIMIT_OR_OVERFLOW, detail)) return keep();

  return { message: OVERFLOW_MESSAGE, suggestNewChat: true };
}
