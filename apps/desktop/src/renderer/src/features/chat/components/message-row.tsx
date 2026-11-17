import { useEffect, useState } from "react";
import { Markdown } from "../../../components/markdown.js";
import { type MessageView } from "../../../lib/client.js";
import { copyText } from "../../../lib/clipboard.js";
import { messageReasoning, messageText, parseToolCard } from "../../../state/chat.js";
import { BotAvatar } from "../../bots/components/bot-avatar.js";
import { ToolCardView } from "./tool-card.js";
import "./message-row.css";

/** 超过这个量级才折叠：值不值得多一个按钮，取决于它真的挡不挡视线 */
const FOLD_OVER_CHARS = 2000;
const FOLD_OVER_LINES = 40;
/** 折叠后先给这么多字：够判断"是不是我想看的那段" */
const FOLD_KEEP_CHARS = 1200;
/** "已复制"停留多久：太短看不见，一直留着会让下一次点击看起来没生效 */
const COPY_FEEDBACK_MS = 1500;

/** HH:mm。给的是"什么时候说的"，不是"多久以前"——一屏里统一给精确时刻才对得上时间线 */
function clockOf(ts: number): string {
  const date = new Date(ts);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** 按码点数，不按 UTF-16 长度：emoji 与生僻字占两个 code unit，按 length 算会凭空多一倍 */
function codePointCount(text: string): number {
  return Array.from(text).length;
}

/**
 * 从 text 头里取最多 max 个码点。
 *
 * 必须按码点切：按 length 切正好落在 emoji 的代理对中间时，界面上会留下一个"半个字符"，
 * 用户看到的是折叠处凭空多了一个怪字。
 */
function takeCodePoints(text: string, max: number): { value: string; used: number; cut: boolean } {
  if (max === Number.POSITIVE_INFINITY) return { value: text, used: 0, cut: false };
  const points = Array.from(text);
  if (points.length <= max) return { value: text, used: points.length, cut: false };
  return { value: points.slice(0, max).join(""), used: max, cut: true };
}

export function MessageRow({
  message,
  streaming,
  botName,
  author,
  posInSet,
  setSize,
}: {
  message: MessageView;
  streaming: boolean;
  /** 兜底名字：消息没记作者（旧数据/单聊）时用它 */
  botName: string;
  /** 群聊里这条消息的作者；单聊为 null */
  author: { name: string; emoji: string; avatar?: string | null } | null;
  /**
   * 这条消息在整个列表里的位置（1 起）与总数。
   *
   * 虚拟化只把窗口内的行挂进 DOM，读屏据此算出的"第 n 条，共 m 条"会变成窗口自己的数字。
   * 显式给出去，屏外内容被省略才不会读成"到头了"。
   */
  posInSet: number;
  setSize: number;
  /**
   * 列表里的前一条（首条为 null）。
   *
   * 用来判断"该紧排还是松排"：同一个人连续说话要收窄间距，换人/换角色要放开；
   * 日期分隔也只在这条是当天第一条时出现。行间距的算法见
   * hooks/use-virtual-list.ts 顶部关于"间距必须算进行高"的注释。
   */
  prev?: MessageView | null;
}): React.JSX.Element {
  const isUser = message.role === "user";
  const text = messageText(message);
  const reasoning = messageReasoning(message);
  // 折叠状态只活在这一行里：写进 store 就要为"展开过哪几条"做持久化，
  // 而这件事对用户体验只值一次会话内的记忆
  const [expanded, setExpanded] = useState(false);
  // 每次点击都换一个新对象，effect 才会重排定时器——否则第二次点击沿用上一次的倒计时
  const [copyFeedback, setCopyFeedback] = useState<{ ok: boolean } | null>(null);

  useEffect(() => {
    if (copyFeedback === null) return;
    const timer = setTimeout(() => setCopyFeedback(null), COPY_FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [copyFeedback]);

  /**
   * 虚拟列表靠 data-vrow-id 把 DOM 节点映射回消息 id 采集高度；
   * aria-posinset / aria-setsize 告诉读屏这条在**整个会话**里是第几条、共几条。
   *
   * role="article" 是必须显式给的，不能指望 <li> 的隐式 listitem：
   * 列表容器是 <ul role="log">，Chromium 在非 list 容器里的 <li> 会映射成 role="none"
   * 并从无障碍树里剔除（实测 CDP AX 树里每个 .msg 都是 role=none / ignored=true）。
   * 那样一来 posinset/setsize 挂在一个不存在的节点上，读屏根本读不到。
   * article 支持 aria-posinset / aria-setsize，也是"日志里的一条消息"的惯用角色。
   */
  const vrow = {
    "data-vrow-id": message.id,
    role: "article",
    "aria-posinset": posInSet,
    "aria-setsize": setSize,
  };

  const copy = async (): Promise<void> => {
    setCopyFeedback({ ok: await copyText(text) });
  };

  // 系统提示不是谁说的话：居中的浅色一行，不能显示"你/角色"标签
  if (message.role === "system") {
    return (
      <li className="msg msg--system" {...vrow}>
        <div className="msg__system" data-testid="system-notice">
          {text}
        </div>
      </li>
    );
  }

  /*
   * 折叠的判据是"长"，不是"重要"：只按字数（或行数）一刀切，用户能预料它什么时候出现。
   * 流式中不折：内容还在长，折了会让用户以为回复只有这么点。
   */
  const foldable =
    !streaming &&
    text.length > FOLD_KEEP_CHARS &&
    (text.length > FOLD_OVER_CHARS || text.split("\n").length > FOLD_OVER_LINES);
  const folded = foldable && !expanded;
  const totalChars = foldable ? codePointCount(text) : 0;

  /*
   * 按片段顺序渲染：文本、工具卡交替出现时顺序才对。
   * 折叠预算是**跨片段**算的：一条消息里可能有"文字 → 工具卡 → 文字"，
   * 只截第一段的话，折起来的部分会比 1200 字多出一整张卡。
   */
  const body: React.JSX.Element[] = [];
  let rest = folded ? FOLD_KEEP_CHARS : Number.POSITIVE_INFINITY;
  for (const part of message.parts) {
    if (rest <= 0) break;
    if (part.kind === "tool_call") {
      const card = parseToolCard(part.content);
      if (card !== null) body.push(<ToolCardView key={part.id} card={card} />);
      continue;
    }
    // 推理过程单独在上面渲染，这里只排正文
    if (part.kind !== "text") continue;
    const slice = takeCodePoints(part.content, rest);
    rest -= slice.used;
    body.push(
      /*
       * data-testid 留在这层：Markdown 只接 text/streaming/className，不转发任意属性；
       * E2E 靠"每条消息一个文本块"计数，选择器不能随渲染器实现漂移。
       */
      <div key={part.id} className="msg__body" data-testid={isUser ? "user-text" : "bot-text"}>
        <Markdown className="msg__text" text={slice.value} streaming={streaming} />
      </div>,
    );
    if (slice.cut) break;
  }

  return (
    <li className={`msg msg--${isUser ? "user" : "bot"}`} {...vrow}>
      {isUser ? null : (
        <div className="msg__avatar">
          {/* 旧历史没有 authorAgentId：留空这一列保持对齐，不摆一个假头像 */}
          {author === null ? null : <BotAvatar agent={author} size={28} />}
        </div>
      )}
      <div className="msg__content">
        <div className="msg__head">
          {/*
            署名每条都可见，不藏进悬停：群聊里"这句是谁说的"是分开两条回复的唯一依据，
            藏起来等于让用户靠语气猜（group.spec 也断言 .msg__role 里有名字）。
          */}
          <span className="msg__role">{isUser ? "你" : author === null ? botName : author.name}</span>
          <time className="msg__time" dateTime={new Date(message.createdAt).toISOString()}>
            {clockOf(message.createdAt)}
          </time>
          {text === "" ? null : (
            /*
             * 悬停才出现，但一直留在无障碍树里：键盘 Tab 能到、读屏能念到，
             * 只是不给它占据视觉空间（opacity + pointer-events，不写 display:none）。
             */
            <button type="button" className="msg__copy" data-testid="msg-copy" onClick={() => void copy()}>
              {copyFeedback === null ? "复制" : copyFeedback.ok ? "已复制" : "复制失败"}
            </button>
          )}
        </div>
        {reasoning ? <div className="msg__reasoning">{reasoning}</div> : null}

        {body}

        {foldable ? (
          <button
            type="button"
            className="msg__fold"
            data-testid="msg-fold"
            // 读屏要知道这团文字现在是展开还是收起的，不能只靠按钮文案里的动词
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? "收起" : `展开全文（共 ${totalChars} 字）`}
          </button>
        ) : null}

        {/* 流式光标：回合结束就消失，E2E 靠 .caret 归零判断"回完了" */}
        {streaming ? <span className="caret" aria-hidden="true" /> : null}
      </div>
    </li>
  );
}
