import { avatarPresetById } from "../avatar/presets.js";
import { BOT_PRESETS, type BotPreset } from "../presets.js";
import "./preset-strip.css";

/**
 * 「从模板开始」：一排六个现成的同事。
 *
 * 面对空白人格框，多数人不知道写什么，于是要么空着、要么写一句"专业高效"——
 * 那等于没写。这里给六个能立刻干活的人设，点一下把名字和人格一起填进草稿。
 *
 * 这一排只管"把模板交出去"：填进草稿之后能改、能撤销，都由表单那只手决定。
 * 拿 status 而不是自己存提示，也是为了"填完提示说什么"只有一处定义。
 */
export function PresetStrip({
  onPick,
  status,
}: {
  onPick: (preset: BotPreset) => void;
  /** 填完之后的提示条（含「撤销」），null 表示还没点过 */
  status: React.ReactNode;
}): React.JSX.Element {
  return (
    <section
      className="bot-form__section preset-strip"
      aria-labelledby="bot-preset-title"
      data-testid="bot-preset-strip"
    >
      <header className="bot-form__section-head">
        <h3 className="bot-form__section-title" id="bot-preset-title">
          从模板开始
        </h3>
        <span className="bot-form__section-hint">点一个，名字和人格一起填好</span>
      </header>
      <div className="preset-strip__grid">
        {BOT_PRESETS.map((preset) => {
          // 头像 id 和 avatar/presets.tsx 对不上时只是少一个图标：宁可卡片缺图，也别整块表单崩掉
          const Svg = avatarPresetById(preset.avatar)?.Svg;
          return (
            <button
              key={preset.id}
              type="button"
              className="preset-strip__card"
              onClick={() => onPick(preset)}
              data-testid={`bot-preset-${preset.id}`}
            >
              {Svg === undefined ? null : (
                <span className="preset-strip__avatar" aria-hidden="true">
                  <Svg />
                </span>
              )}
              <span className="preset-strip__text">
                <span className="preset-strip__name">{preset.name}</span>
                <span className="preset-strip__intro">{preset.intro}</span>
              </span>
            </button>
          );
        })}
      </div>
      {status}
    </section>
  );
}
