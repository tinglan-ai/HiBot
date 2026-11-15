import { ApiError } from "./client.js";

/**
 * 错误条上的重试动作。
 *
 * 两条路径不能混：
 * - send：宿主还没收下这条用户消息（或根本没连上），用**同一个** clientMessageId 重发；
 * - regenerate：宿主已经收下了，只是回复失败。再发一次同一条消息只会拿到 409，
 *   正确做法是让宿主用原消息文本重跑助手回合。
 */
export type RetryAction =
  | { kind: "send"; text: string; clientMessageId: string }
  | { kind: "regenerate"; messageId: string };

/**
 * 一次发送失败后该给用户哪个按钮。
 *
 * 判据不是 HTTP 状态码，而是"服务器有没有这条用户消息"：网络断了也可能其实已经收到，
 * 只有查一遍库才能确定。查到了却再发一次，用户会得到一个 409 并且永远等不到回复。
 */
export function planSendFailure(input: {
  text: string;
  clientMessageId: string;
  /** 按 clientMessageId 在历史里查到的用户消息 id；null = 没查到 */
  persistedMessageId: string | null;
}): RetryAction {
  if (input.persistedMessageId !== null) {
    return { kind: "regenerate", messageId: input.persistedMessageId };
  }
  return { kind: "send", text: input.text, clientMessageId: input.clientMessageId };
}

/** 按钮文案：首次失败叫「重试」，回复失败叫「重新生成」 */
export function retryLabel(action: RetryAction): "重试" | "重新生成" {
  return action.kind === "send" ? "重试" : "重新生成";
}

/**
 * 重试本身又失败了，还值不值得再给一次按钮。
 *
 * 4xx 是"这条路本身走不通"（消息已有回复、会话没了、参数不对），再点一次只是同一个错；
 * 断网与 5xx 是暂时性的，值得让用户再试。
 */
export function canRetryAgain(error: unknown): boolean {
  return !(error instanceof ApiError) || error.status >= 500;
}
