/**
 * WCAG 对比度计算。
 *
 * 为什么要这个：`00-tokens.css` 里每个主题色都注了三条对比度锚点的实测值，但那些是
 * **手算一次写进注释**的——注释不会因为有人改了色值而变红。这一轮修视觉问题时发现
 * 暗色下有两处灰底灰字几乎看不见（首屏骨架的块叠在 #130e0c 上只有约 1.2:1），
 * 而"目测不到 4.5:1"不能当验收。所以把公式落成纯函数，让测试去断言数字。
 *
 * 只支持本仓库实际会用的颜色写法：`#rgb` / `#rrggbb` / `rgb(r g b)` / `rgba(r g b / a)`。
 * 不引依赖（`color-mix`、`oklch` 这些解析起来是另一件事，真用到再说）。
 */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

/**
 * 把颜色字符串解析成 0–255 的 RGB。
 *
 * 认不出来就抛错而不是返回一个默认色：静默返回黑/白会让对比度算出一个假数字，
 * 而这条函数存在的全部意义就是"别给假数字"。
 */
export function parseColor(input: string): Rgb {
  const text = input.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text);
  const hexDigits = hex?.[1];
  if (hexDigits !== undefined) {
    const full = hexDigits.length === 3 ? [...hexDigits].map((c) => c + c).join("") : hexDigits;
    return {
      r: Number.parseInt(full.slice(0, 2), 16),
      g: Number.parseInt(full.slice(2, 4), 16),
      b: Number.parseInt(full.slice(4, 6), 16),
    };
  }
  const rgb = /^rgba?\(([^)]+)\)$/i.exec(text);
  const rgbBody = rgb?.[1];
  if (rgbBody !== undefined) {
    // "18 14 12" 与 "18, 14, 12" 两种写法都接受；alpha 用 "/" 分隔，忽略
    const body = rgbBody.split("/")[0] ?? "";
    const parts = body.split(/[\s,]+/).filter((p) => p !== "");
    if (parts.length >= 3) {
      return { r: Number(parts[0]), g: Number(parts[1]), b: Number(parts[2]) };
    }
  }
  throw new Error(`认不出的颜色：${input}`);
}

/** 把 RGB 转成 WCAG 用的线性光通道值（sRGB 反伽马）。 */
function linearize(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** 相对亮度（WCAG 2.x 定义，0 = 黑，1 = 白）。 */
export function relativeLuminance(color: Rgb | string): number {
  const rgb = typeof color === "string" ? parseColor(color) : color;
  return 0.2126 * linearize(rgb.r) + 0.7152 * linearize(rgb.g) + 0.0722 * linearize(rgb.b);
}

/**
 * 对比度比值：1（同色）到 21（纯黑 vs 纯白）。
 *
 * WCAG 的阈值：正文 4.5:1、大字（≥18.66px 粗体或 ≥24px）3:1、
 * 界面组件与非文本图形 3:1。低于这个数的文字在弱视/劣质屏上等于没有。
 */
export function contrastRatio(foreground: Rgb | string, background: Rgb | string): number {
  const a = relativeLuminance(foreground);
  const b = relativeLuminance(background);
  const lighter = Math.max(a, b);
  const darker = Math.min(a, b);
  return (lighter + 0.05) / (darker + 0.05);
}
