import type { AvatarSize } from "@hibot/protocol";
import { avatarUrl } from "../../../lib/client.js";
import { avatarPresetById } from "../avatar/presets.js";

/** 头像渲染只需要这两个字段，别把整个 AgentSummary 传进来 */
export interface BotAvatarAgent {
  emoji: string;
  avatar?: string | null;
}

/**
 * 头像三态：预设 SVG / 上传图 / emoji 兜底。
 *
 * 名字永远在头像旁边，所以整块对读屏是装饰性的（aria-hidden），
 * 不让读屏把"图片"或 SVG 的形状念一遍。
 */
export function BotAvatar({
  agent,
  size,
}: {
  agent: BotAvatarAgent;
  size: number;
}): React.JSX.Element {
  const avatar = agent.avatar ?? null;
  const presetMatch = avatar?.match(/^preset:([a-z0-9-]{1,32})$/);
  const preset = presetMatch?.[1] === undefined ? undefined : avatarPresetById(presetMatch[1]);
  const uploadMatch = avatar?.match(/^upload:([a-f0-9]{64})$/);
  const uploadId = uploadMatch?.[1];
  // 请求最近的固定档，而不是按显示像素现造一张：服务端只存三档
  const requestSize: AvatarSize = size <= 32 ? 32 : size <= 64 ? 64 : 128;

  return (
    <span className="bot-avatar" style={{ width: size, height: size }} aria-hidden="true" data-testid="bot-avatar">
      {preset?.image !== undefined ? (
        <img className="bot-avatar__image" src={preset.image} alt="" draggable={false} />
      ) : preset?.Svg !== undefined ? (
        <preset.Svg />
      ) : uploadId !== undefined ? (
        <img
          className="bot-avatar__image"
          src={avatarUrl(uploadId, requestSize)}
          alt=""
          draggable={false}
        />
      ) : (
        <span className="bot-avatar__emoji" style={{ fontSize: Math.max(10, Math.round(size * 0.82)) }}>
          {agent.emoji}
        </span>
      )}
    </span>
  );
}
