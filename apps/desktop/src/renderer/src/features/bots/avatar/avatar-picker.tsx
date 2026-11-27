import { useCallback, useState } from "react";
import { BOT_EMOJIS } from "../../../lib/agents.js";
import type { HibotClient } from "../../../lib/client.js";
import { AVATAR_PRESETS, avatarPresetById } from "../avatar/presets.js";
import { AvatarCropModal } from "../avatar/avatar-crop-modal.js";
import { BotAvatar } from "../components/bot-avatar.js";

/**
 * Bot 表单里的头像选择。
 *
 * 预设、emoji、上传共用同一份 avatar 值：预设存 preset:<id>，emoji 存 null，
 * 上传存 upload:<sha256>。表单里没有第三个"头像类型"字段，少一处能不同步的状态。
 */
export function AvatarPicker({
  client,
  avatar,
  emoji,
  onAvatarChange,
  onEmojiChange,
}: {
  client: HibotClient;
  avatar: string | null;
  emoji: string;
  onAvatarChange: (avatar: string | null) => void;
  onEmojiChange: (emoji: string) => void;
}): React.JSX.Element {
  const [cropOpen, setCropOpen] = useState(false);
  const closeCrop = useCallback(() => setCropOpen(false), []);
  /** 当前选中的预设（如果有）：位图与矢量的说明文案不一样 */
  const currentPreset = avatar?.startsWith("preset:")
    ? avatarPresetById(avatar.slice("preset:".length))
    : undefined;

  return (
    <div className="avatar-picker" data-testid="avatar-picker">
      <div className="avatar-picker__preview">
        <BotAvatar agent={{ emoji, avatar }} size={64} />
        <div className="avatar-picker__summary">
          <span className="settings__label">当前头像</span>
          <span className="settings__hint">
            {avatar?.startsWith("upload:")
              ? "上传的图片，按圆形裁剪后保存。"
              : currentPreset?.image !== undefined
                ? "生图角色头像，配色固定。"
                : currentPreset !== undefined
                  ? "内置图案，会跟随主题色。"
                  : "先用 emoji 代表它，也可以选一个头像或上传图片。"}
          </span>
        </div>
      </div>

      <div className="avatar-picker__section">
        <span className="settings__label" id="avatar-preset-label">
          内置头像
        </span>
        <div className="avatar-picker__grid" role="group" aria-labelledby="avatar-preset-label">
          {AVATAR_PRESETS.map((preset) => {
            const active = avatar === `preset:${preset.id}`;
            const Svg = preset.Svg;
            return (
              <button
                key={preset.id}
                type="button"
                className={`avatar-picker__preset${active ? " avatar-picker__preset--active" : ""}`}
                aria-pressed={active}
                aria-label={`${preset.category}头像：${preset.label}`}
                title={`${preset.category} · ${preset.label}`}
                onClick={() => onAvatarChange(`preset:${preset.id}`)}
                data-testid={`avatar-preset-${preset.id}`}
              >
                {preset.image === undefined ? (
                  <span className="avatar-picker__preset-icon">
                    {/* 矢量预设一定有 Svg；这里用局部变量是为了让类型收窄，不是防御式编程 */}
                    {Svg === undefined ? null : <Svg />}
                  </span>
                ) : (
                  <img
                    className="avatar-picker__preset-image"
                    src={preset.image}
                    alt=""
                    draggable={false}
                  />
                )}
                <span className="avatar-picker__preset-label">{preset.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="avatar-picker__section">
        <span className="settings__label" id="avatar-emoji-label">
          或选一个 emoji
        </span>
        <div className="bot-emoji" role="group" aria-labelledby="avatar-emoji-label">
          {BOT_EMOJIS.map((value) => {
            const active = avatar === null && emoji === value;
            return (
              <button
                key={value}
                type="button"
                className={`bot-emoji__option${active ? " bot-emoji__option--active" : ""}`}
                aria-pressed={active}
                aria-label={`头像 ${value}`}
                onClick={() => {
                  onAvatarChange(null);
                  onEmojiChange(value);
                }}
                data-testid={`avatar-emoji-${value}`}
              >
                {value}
              </button>
            );
          })}
        </div>
      </div>

      <button
        type="button"
        className="btn btn--ghost btn--sm avatar-picker__upload"
        onClick={() => setCropOpen(true)}
        data-testid="avatar-upload"
      >
        {avatar?.startsWith("upload:") ? "重新上传图片" : "上传图片"}
      </button>

      {cropOpen ? (
        <AvatarCropModal
          onClose={closeCrop}
          onConfirm={async (input) => {
            // 先落 blob 再改 avatar：失败时这里抛出去，picker 仍保留原头像
            const id = await client.uploadAvatar(input);
            onAvatarChange(`upload:${id}`);
          }}
        />
      ) : null}
    </div>
  );
}
