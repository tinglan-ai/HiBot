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
}: {
  message: MessageView;
  streaming: boolean;
  /** 兜底名字：消息没记作者（旧数据/单聊）时用它 */
  botName: string;
  /** 群聊里这条消息的作者；单聊为 null */
  author: { name: string; emoji: string; avatar?: string | null } | null;
}): React.JSX.Element {
  const isUser = message.role === "user";
  const text = messageText(message);
  const reasoning = messageReasoning(message);

  // 系统提示不是谁说的话：居中的浅色一行，不能显示"你/角色"标签
  if (message.role === "system") {
    return (
      <li className="msg msg--system">
        <div className="msg__system" data-testid="system-notice">
          {text}
        </div>
      </li>
    );
  }

  return (
    <li className={`msg msg--${isUser ? "user" : "bot"}`}>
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
