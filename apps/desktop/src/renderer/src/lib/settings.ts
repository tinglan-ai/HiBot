import type { SaveModelSettingsInput } from "@hibot/protocol";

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
  // 只放行 http(s)：file:// 之类的地址 fetch 时会走别的协议，等于开了本地文件读取的口子
  if (!/^https?:\/\/\S+$/i.test(baseURL)) errors.baseURL = "地址要以 http:// 或 https:// 开头";
  if (model === "") errors.model = "模型名不能为空";

  if (errors.baseURL !== undefined || errors.model !== undefined) return { ok: false, errors };

  // apiKey 为空时必须整个键都省略：宿主靠"没这个字段"判断沿用旧密钥，传空串会被当成"改成空"
  return { ok: true, payload: { baseURL, model, ...(apiKey === "" ? {} : { apiKey }) } };
}

/** 密钥明文不出宿主进程，界面只能给尾号，让用户确认改的是哪一把。 */
export function keyLabel(keyTail: string | null): string {
  return keyTail === null ? "未配置密钥" : `已配置（sk-…${keyTail}）`;
}
