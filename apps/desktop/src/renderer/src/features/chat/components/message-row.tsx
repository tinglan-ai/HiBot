import { type MessageView } from "../../../lib/client.js";
import { messageReasoning, messageText, parseToolCard } from "../../../state/chat.js";
import { BotAvatar } from "../../bots/components/bot-avatar.js";
import { ToolCardView } from "./tool-card.js";
import "./message-row.css";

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
}): React.JSX.Element {
  const isUser = message.role === "user";
  const text = messageText(message);
  const reasoning = messageReasoning(message);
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

  return (
    <li className={`msg msg--${isUser ? "user" : "bot"}`} {...vrow}>
      <div className="msg__role">
        {isUser ? (
          "你"
        ) : author === null ? (
          botName
        ) : (
          <>
            {/* 群聊里同一个回复区里坐着几个人，不署名用户只能靠语气猜是谁 */}
            <BotAvatar agent={author} size={16} />
            <span>{author.name}</span>
          </>
        )}
      </div>
      {reasoning ? <div className="msg__reasoning">{reasoning}</div> : null}

      {/* 按片段顺序渲染：文本、工具卡交替出现时顺序才对 */}
      {message.parts.map((part) => {
        if (part.kind === "tool_call") {
          const card = parseToolCard(part.content);
          return card ? <ToolCardView key={part.id} card={card} /> : null;
        }
        if (part.kind === "text") {
          return (
            <div key={part.id} className="msg__text" data-testid={isUser ? "user-text" : "bot-text"}>
              {part.content}
            </div>
          );
        }
        return null;
      })}

      {streaming && text.length === 0 ? <span className="caret" aria-hidden="true" /> : null}
      {streaming && text.length > 0 ? <span className="caret" aria-hidden="true" /> : null}
    </li>
  );
}
