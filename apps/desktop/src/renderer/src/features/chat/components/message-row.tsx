import { lazy, Suspense, useEffect, useState } from "react";
import { Markdown } from "../../../components/markdown.js";
import { blobUrl, type HibotClient, type MessageView, type PartView } from "../../../lib/client.js";
import { copyText } from "../../../lib/clipboard.js";
import { delegationAriaLabel, delegationLabel } from "../../../lib/delegation-label.js";
import {
  messageReasoning,
  messageText,
  parseImageAttachment,
  parseToolCard,
  PENDING_STATUS_LABEL,
  type ImageAttachment,
  type PendingMessage,
} from "../../../state/chat.js";
import { BotAvatar } from "../../bots/components/bot-avatar.js";
import { ToolCardView } from "./tool-card.js";
import "./message-row.css";

const LazyCompactionPart = lazy(async () => import("./compaction-part.js").then((module) => ({ default: module.CompactionPart })));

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

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/**
 * 连发判定的时间窗。
 *
 * 5 分钟是"一次对话"的直觉长度：发完一句话想补一句，通常都在几分钟内；
 * 隔了半小时的两句话，用户在时间线上期待看到新的一段（所以要把名字和头像放回来）。
 */
const GROUP_WINDOW_MS = 5 * MINUTE;

/** 本地零点：日期分隔按日历日划，不是按 24 小时（23:50 与次日 00:10 是两天） */
function startOfLocalDay(ts: number): number {
  const date = new Date(ts);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/**
 * 日期分隔的文案：今天 / 昨天 / 2026-11-16。
 *
 * 两天以外直接给绝对日期，不用"3 天前"：翻历史时用户找的是"16 号那天聊了什么"，
 * 相对时间越久越没法在时间线上定位。补零成 ISO 形式是为了竖着扫一列时不长短不一。
 */
function dayLabelOf(ts: number, now: number): string {
  // 两个本地零点相减再四舍五入：夏令时地区某些日子是 23 或 25 小时，整除会算错一天
  const days = Math.round((startOfLocalDay(now) - startOfLocalDay(ts)) / DAY);
  if (days === 0) return "今天";
  if (days === 1) return "昨天";
  const date = new Date(ts);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * 这一条是不是上一条的"续说"。
 *
 * 三个条件缺一不可：
 * - 同角色：用户与 Bot 两侧的排版本来就是反的，混在一组里会让对齐跳来跳去；
 * - 同作者：群聊里两个 Bot 接连发言必须显式分开——这是分组存在的核心价值，
 *   否则整屏都是没有署名的正文，用户只能靠语气猜谁在说；
 * - 时间挨得近：隔了半小时还说"同一个人连发"就是骗人。
 *
 * 时间差为负（时钟回拨、历史数据乱序）也算连发：它们是相邻的两条，
 * 与"谁先说的"无关，紧排总比凭空多一段间隔更像那件事。
 */
function isContinuation(prev: MessageView | null | undefined, message: MessageView): boolean {
  if (prev === null || prev === undefined) return false;
  return (
    prev.role === message.role &&
    prev.authorAgentId === message.authorAgentId &&
    message.createdAt - prev.createdAt < GROUP_WINDOW_MS
  );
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

/**
 * 一张 Bot 生成的图，带「复制路径」。
 *
 * 复制状态只活在这一张图上：一条回复里可能有好几张图，各自点各自的效果才对
 * （提到 MessageRow 上就只有一粒状态，点第二张会让第一张也显示"已复制"）。
 *
 * 不新做浮层：图下面一行小字就是全部交互，点图不开大图（聊天窗口滚动里的
 * 浮层要处理焦点陷阱、Esc、点外部关闭，为一个"看看大图"不值当）。
 */
/**
 * 图取不到时的那一行字。
 *
 * 三种来源都长得一样，所以不猜是哪一种：只说「这张图已经不在了」，加一句可能的原因。
 * 独立成一个组件是为了能在没有 jsdom 的单测里直接渲染它（<img onError> 那条路
 * 静态渲染走不到——真正的失败态只有真机能看到）。
 */
export function AttachmentUnavailable({ alt }: { alt: string }): React.JSX.Element {
  return (
    <div className="msg__attachment-missing" data-testid="msg-attachment-missing" role="img" aria-label={alt}>
      <span className="msg__attachment-missing-icon" aria-hidden="true" />
      <span className="msg__attachment-missing-text">这张图已经不在了（可能被清理过，或来自另一台机器）</span>
    </div>
  );
}

function AttachmentImage({ image }: { image: ImageAttachment }): React.JSX.Element {
  const [copyFeedback, setCopyFeedback] = useState<{ ok: boolean } | null>(null);
  /**
   * 图取不到（404 / 磁盘上的文件被清理过 / 从另一台机器导入的包没带图）。
   *
   * 不处理的结果就是一个碎图标：用户不知道是"网断了""还没加载"还是"图没了"。
   * 这里只在他真看到失败时才替换成一句话——**不预判**，因为大多数时候图是在的。
   */
  const [broken, setBroken] = useState(false);
  const path = image.path;

  useEffect(() => {
    if (copyFeedback === null) return;
    const timer = setTimeout(() => setCopyFeedback(null), COPY_FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [copyFeedback]);

  const copyPath = async (fullPath: string): Promise<void> => {
    setCopyFeedback({ ok: await copyText(fullPath) });
  };

  return (
    <figure className="msg__attachment" data-testid="msg-attachment">
      {/*
        alt 用宿主给的提示词（模型当时写的那句），比"图片"有用得多；
        给不出来时才退回一句固定说明——alt 空着读屏会直接跳过这张图。

        **刻意不加 loading="lazy"**：消息流本身是虚拟滚动的（屏幕外的行根本不渲染），
        真正被挂出来的图都在视口里，lazy 省不下什么；反过来它会让图依赖
        IntersectionObserver 的触发——在没有合成/绘制的环境（HIBOT_HEADLESS=1 下跑
        E2E 就是这样）里那一步永远不来，图一直是 naturalWidth=0。
        这是被 e2e/image-gen.spec.ts 真抓到的一回：接口 200、PNG 合法、浏览器就是不解码。
      */}
      {/*
        width/height 不是用来定尺寸的（CSS 仍然 max-width: min(100%, 512px) + height: auto，
        比例由浏览器按属性里的宽高维持）：它的作用是让浏览器在解码之前就知道该留多大一块地方。
        没有这两个属性的话，长会话里图一解码出来，整行会突然长高，虚拟滚动就得跳一次。
      */}
      {broken ? (
        <AttachmentUnavailable alt={image.alt ?? "Bot 生成的图片"} />
      ) : (
        <img
          className="msg__attachment-image"
          src={blobUrl(image.url)}
          alt={image.alt ?? "Bot 生成的图片"}
          {...(image.width === null || image.height === null
            ? {}
            : { width: image.width, height: image.height })}
          onError={() => setBroken(true)}
        />
      )}
      {/*
        只有知道文件在哪儿时才给动作：宿主没给 path 时先复制一个"猜出来的路径"
        等于骗用户去资源管理器里找一个不存在的地方。
      */}
      {path === null ? null : (
        <figcaption className="msg__attachment-meta">
          <button
            type="button"
            className="msg__attachment-action"
            data-testid="msg-attachment-copy"
            title={path}
            onClick={() => void copyPath(path)}
          >
            {copyFeedback === null ? "复制路径" : copyFeedback.ok ? "已复制" : "复制失败"}
          </button>
        </figcaption>
      )}
    </figure>
  );
}

/**
 * 一个附件片段：认得出是图就画图，认不出就把原文摆出来。
 *
 * 退化发生在**片段**这一层：认不出的一张图只赔上它自己，整条消息照常显示。
 * 反过来（整条消息渲染失败）会让一段几百字的回复因为末尾一张坏图而凭空消失。
 */
function AttachmentPart({ part }: { part: PartView }): React.JSX.Element {
  const image = parseImageAttachment(part.content);
  if (image === null) {
    return (
      <div className="msg__body msg__text" data-testid="msg-attachment-text">
        {part.content}
      </div>
    );
  }
  return <AttachmentImage image={image} />;
}

export function MessageRow({
  message,
  streaming,
  botName,
  author,
  posInSet,
  setSize,
  prev = null,
  client,
  onCompactionUpdated,
}: {
  message: MessageView;
  streaming: boolean;
  /**
   * 宿主客户端：工具卡上的「撤销这一轮」要用它。不传就没有那颗按钮——
   * 静态渲染的用例与"没有宿主的壳"都走这条路。
   */
  client?: HibotClient;
  onCompactionUpdated?: (partId: string, updatedContent: string) => void;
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
  /** 历史旧数据可能没有这个 key；配合 store 的归一化，这里只认"有 / null"两种 */
  const delegation = message.delegation ?? null;
  /** 委派理由的展开状态同样只活在这一行：它不是需要跨会话记住的偏好 */
  const [delegationOpen, setDelegationOpen] = useState(false);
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

  /** 紧排：同一作者紧接着又说话，头像与名字都不重复出现 */
  const continues = isContinuation(prev, message);
  /**
   * 日期分隔挂在**这一行的盒子里**，不是独立的一行。
   *
   * 虚拟滚动按"测到的一行高度"推进，凭空多一个 li 就要在模型里多认一种行，
   * 而它只属于紧跟着的那条消息——放进行盒子，高度被一起量到，滚动模型一个字都不用改。
   */
  const newDay = prev === null || prev === undefined || startOfLocalDay(prev.createdAt) !== startOfLocalDay(message.createdAt);
  const divider =
    newDay === false ? null : (
      <div className="msg__day" data-testid="day-divider">
        <span className="msg__day-text">{dayLabelOf(message.createdAt, Date.now())}</span>
      </div>
    );

  // 系统提示不是谁说的话：居中的浅色一行，不能显示"你/角色"标签
  if (message.role === "system") {
    return (
      <li className="msg msg--system" {...vrow}>
        {divider}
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
    // 附件排在折叠预算之前：折叠折的是"太长没读完的文字"，一张已经生成的图没有"只看一半"
    if (part.kind === "attachment") {
      body.push(<AttachmentPart key={part.id} part={part} />);
      continue;
    }
    if (rest <= 0) break;
    if (part.kind === "compaction") {
      body.push(
        <Suspense key={part.id} fallback={<p className="msg__compaction-fallback">{part.content}</p>}>
          <LazyCompactionPart
            content={part.content}
            sessionId={message.sessionId}
            partId={part.id}
            streaming={streaming}
            {...(client === undefined ? {} : { client })}
            {...(onCompactionUpdated === undefined ? {} : { onUpdated: onCompactionUpdated })}
          />
        </Suspense>,
      );
      continue;
    }
    if (part.kind === "tool_call") {
      const card = parseToolCard(part.content);
      if (card !== null) {
        body.push(<ToolCardView key={part.id} card={card} {...(client === undefined ? {} : { client })} />);
      }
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
    <li className={`msg msg--${isUser ? "user" : "bot"}${continues ? " msg--cont" : ""}`} {...vrow}>
      {divider}
      {isUser ? null : (
        <div className="msg__avatar">
          {/*
            旧历史没有 authorAgentId：留空这一列保持对齐，不摆一个假头像。
            连发的后续行也不重复头像——同一张脸连着出现三次，只会让消息流更吵。
            这一列本身留着（grid 的第一列宽度是它撑的），否则正文会蹿到头像下面去。
          */}
          {author === null || continues ? null : <BotAvatar agent={author} size={28} />}
        </div>
      )}
      <div className="msg__content">
        <div className="msg__head">
          {/*
            署名的出现规则：它属于"一段"的第一条，不是每一条。

            在一段的开头，署名必须可见、不藏进悬停——群聊里"这句是谁说的"是分开两条回复的
            唯一依据，藏起来等于让用户靠语气猜（group.spec 也断言 .msg__role 里有名字）。
            连发的后续行则整块省掉：重复的名字占着同一列却说不出新信息。
            时间反过来：同一段里只在悬停时出现（见 message-row.css 的 .msg--cont .msg__time），
            它还在 DOM 里、读屏仍然念得到，只是不占视觉。
          */}
          {continues ? null : (
            <span className="msg__role">{isUser ? "你" : author === null ? botName : author.name}</span>
          )}
          {delegation !== null && !isUser ? (
            /*
             * 显示在名字之后、时间之前：读起来是"小周 · 由「阿明」委派 · 14:03"。
             * 用 button 而不是 span：理由要能点开，键盘用户也必须够得到。
             */
            <button
              type="button"
              className="msg__delegation"
              data-testid="msg-delegation"
              aria-label={delegationAriaLabel({ byName: delegation.byName, expanded: delegationOpen })}
              aria-expanded={delegationOpen}
              onClick={() => setDelegationOpen((open) => !open)}
            >
              ↳ {delegationLabel({ byName: delegation.byName })}
            </button>
          ) : null}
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
        {/*
          理由紧跟 head、在正文之前：用户点开标签后先看到"为什么叫我"，
          再读回复本身。流式中也显示——委派信息在消息创建时就已经确定了。
        */}
        {delegation !== null && !isUser && delegationOpen ? (
          <blockquote className="msg__delegation-reason" data-testid="msg-delegation-reason">
            {delegation.reason}
          </blockquote>
        ) : null}
        {/* 空串也算"没有思考"：宿主对用户消息会给出空串，不能因此冒出一枚 0 字的胶囊 */}
        {reasoning === null || reasoning.trim() === "" ? null : (
          /*
           * 思考过程默认收起：它属于"我怎么想的"，不是"我说了什么"。
           * 展开状态交给 <details> 自己管（React 不会覆盖用户手动展开的节点），
           * 一行摘要也顺便说明"这里有多少字"，用户知道点开值不值。
           */
          <details className="msg__reasoning" data-testid="msg-reasoning">
            <summary className="msg__reasoning-summary">
              <span className="msg__reasoning-icon" aria-hidden="true" />
              思考过程
              <span className="msg__reasoning-size">{reasoning.length} 字</span>
            </summary>
            <div className="msg__reasoning-body">{reasoning}</div>
          </details>
        )}

        {body}

        {foldable ? (
          <button
            type="button"
            className="msg__fold"
            data-testid="msg-fold"
            // 读屏要知道这团文字现在是展开还是收起的，不能只靠按钮文案里的动词
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
          >
            {expanded ? "收起" : `展开全文（共 ${totalChars} 字）`}
          </button>
        ) : null}

        {/*
          被最大长度掐断：灰字一行，不是错误条——这不是故障，只是它还没写完。
          role="status" 让读屏在这行出现时念一遍（polite），否则视障用户看到的
          仍然是一条"正常结束"的回复，和这次要修的毛病一模一样。
        */}
        {message.truncated === true ? (
          <p className="msg__truncated" data-testid="msg-truncated" role="status">
            这条回复被模型的最大长度截断了，可以让它接着写。
          </p>
        ) : null}

        {/* 流式光标：回合结束就消失，E2E 靠稳定 testid 判断"回完了" */}
        {streaming ? <span className="caret" data-testid="streaming-caret" aria-hidden="true" /> : null}
      </div>
    </li>
  );
}

/**
 * 一条还没送出去的消息（§4.4）：和用户消息同款，多一枚状态徽标。
 * 不在 .thread 里——那条列表每行都参与虚拟滚动的行高测量，而这条随时会消失。
 */
export function PendingRow({
  pending,
  onFocusError,
}: {
  pending: PendingMessage;
  /** 失败时点它去看错误条；重发不在这里（那边才带着原因与判断） */
  onFocusError: () => void;
}): React.JSX.Element {
  const failed = pending.status === "failed";
  return (
    <li
      className={`msg msg--user msg--pending msg--pending-${pending.status}`}
      data-testid="pending-bubble"
      data-pending-status={pending.status}
    >
      <div className="msg__content">
        <div className="msg__head">
          <span className="msg__pending" data-testid="pending-status">
            {PENDING_STATUS_LABEL[pending.status]}
          </span>
          {/* 时间是入队那一刻，不是渲染这一刻 */}
          {pending.createdAt === null ? null : (
            <time className="msg__time" dateTime={new Date(pending.createdAt).toISOString()}>
              {clockOf(pending.createdAt)}
            </time>
          )}
        </div>
        {failed ? (
          // 整块是按钮：键盘够得到，读屏也念得出名字
          <button
            type="button"
            className="msg__body msg__text msg__pending-body"
            data-testid="pending-text"
            onClick={onFocusError}
            title="这条没发出去，点一下看原因"
            /*
             * 按钮的正文就是那句话本身，读屏只会念出内容——它不知道这里"出事了"、更不知道
             * 点下去会发生什么。名字里补上状态与动作，键盘用户才听得出这是一颗能点的失败提示。
             */
            aria-label={`${pending.text}（没发出去，点一下看原因）`}
          >
            {pending.text}
          </button>
        ) : (
          <div className="msg__body msg__text" data-testid="pending-text">
            {pending.text}
          </div>
        )}
      </div>
    </li>
  );
}
