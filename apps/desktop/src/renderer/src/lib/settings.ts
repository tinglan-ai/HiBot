import type { SaveModelSettingsInput } from "@hibot/protocol";
import type { ImageSize, SaveImageSettingsInput } from "./client.js";

/** 表单里三个框都是字符串。密钥留空表示"这次不改"，所以它不能和另外两个一起变成可选。 */
export interface ModelFormValues {
  baseURL: string;
  model: string;
  apiKey: string;
}

export interface ModelFormErrors {
  baseURL?: string;
  model?: string;
}

export type ModelFormCheck =
  | { ok: true; payload: SaveModelSettingsInput }
  | { ok: false; errors: ModelFormErrors };

/**
 * 地址只放行 http(s)：file:// 之类的地址 fetch 时会走别的协议，等于开了本地文件读取的口子。
 *
 * 对话网关与生图网关共用这一条判断——两处各写一遍正则，改一处忘另一处时就会有一边放行。
 */
function httpUrlError(baseURL: string): string | null {
  return /^https?:\/\/\S+$/i.test(baseURL) ? null : "地址要以 http:// 或 https:// 开头";
}

/**
 * 校验表单并顺手拼出 PUT 载荷。
 *
 * 规则与宿主侧 SaveModelSettingsInput 一致：非法值压根不发出去，用户少挨一轮"保存失败"。
 * 这里不复用那个 zod schema 是因为它的报错是字段路径式的，界面上要的是能贴在输入框下面的一句中文。
 */
export function validateModelForm(values: ModelFormValues): ModelFormCheck {
  const baseURL = values.baseURL.trim();
  const model = values.model.trim();
  const apiKey = values.apiKey.trim();

  const errors: ModelFormErrors = {};
  const baseURLError = httpUrlError(baseURL);
  if (baseURLError !== null) errors.baseURL = baseURLError;
  if (model === "") errors.model = "模型名不能为空";

  if (errors.baseURL !== undefined || errors.model !== undefined) return { ok: false, errors };

  // apiKey 为空时必须整个键都省略：宿主靠"没这个字段"判断沿用旧密钥，传空串会被当成"改成空"
  return { ok: true, payload: { baseURL, model, ...(apiKey === "" ? {} : { apiKey }) } };
}

/** 密钥明文不出宿主进程，界面只能给尾号，让用户确认改的是哪一把。 */
export function keyLabel(keyTail: string | null): string {
  return keyTail === null ? "未配置密钥" : `已配置（sk-…${keyTail}）`;
}

/** 生图尺寸三档。越大越贵，默认 1K：第一次配基本都是先出一张看看 */
export const IMAGE_SIZES: ReadonlyArray<{ id: ImageSize; label: string }> = [
  { id: "1k", label: "1K" },
  { id: "2k", label: "2K" },
  { id: "4k", label: "4K" },
];

export const DEFAULT_IMAGE_SIZE: ImageSize = "1k";

/** 生图表单。密钥与模型表单同一个约定：空串 = 这次不改，不能与"改成空"混为一谈 */
export interface ImageFormValues {
  baseURL: string;
  model: string;
  size: ImageSize;
  apiKey: string;
}

export interface ImageFormErrors {
  baseURL?: string;
  model?: string;
}

export type ImageFormCheck =
  | { ok: true; payload: SaveImageSettingsInput }
  | { ok: false; errors: ImageFormErrors };

/**
 * 校验收到的生图表单并拼出 PUT 载荷（规则与 validateModelForm 同一套）。
 *
 * size 不校验：它是三选一的联合类型，界面上只有三个按钮，第四种值从这里进不来。
 */
export function validateImageForm(values: ImageFormValues): ImageFormCheck {
  const baseURL = values.baseURL.trim();
  const model = values.model.trim();
  const apiKey = values.apiKey.trim();

  const errors: ImageFormErrors = {};
  const baseURLError = httpUrlError(baseURL);
  if (baseURLError !== null) errors.baseURL = baseURLError;
  if (model === "") errors.model = "模型名不能为空";

  if (errors.baseURL !== undefined || errors.model !== undefined) return { ok: false, errors };

  // 空密钥必须整个键都省略：宿主靠"没这个字段"判沿用旧密钥，传空串会被当成"改成空"
  return {
    ok: true,
    payload: { baseURL, model, size: values.size, ...(apiKey === "" ? {} : { apiKey }) },
  };
}
