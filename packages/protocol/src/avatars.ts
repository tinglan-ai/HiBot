import { z } from "zod";

/**
 * 头像引用。
 *
 * 只允许两种形态：
 * - preset:<id>：内置 SVG 的 id，纯文本即可渲染，不占磁盘；
 * - upload:<sha256>：上传图的 blob id，按内容寻址，同一个文件永远指向同一个 blob。
 *
 * 用单独一列而不是把 dataURL 塞进 agents：dataURL 会跟着每个列表接口到处跑，
 * 一条 128px 的 PNG 就能把 Bot 列表撑成几百 KB。
 */
export const AgentAvatarRef = z
  .string()
  .regex(/^(preset:[a-z0-9-]{1,32}|upload:[a-f0-9]{64})$/, "头像引用格式不对");
export type AgentAvatarRef = z.infer<typeof AgentAvatarRef>;

/** 上传图必须是 PNG：服务端只验 PNG 的 IHDR，别的格式换个扩展名就能骗过校验 */
const PNG_DATA_URL = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;

/**
 * 上传头像的三档尺寸（dataURL）。
 *
 * 三张图必须一起交：只传一张大图让宿主自己缩，等于把图像处理的活推给服务端，
 * 而且宿主没有浏览器 canvas，缩放算法会和用户看到的裁剪结果不一致。
 */
export const AvatarUploadInput = z.object({
  s32: z.string().regex(PNG_DATA_URL, "32px 头像必须是 PNG dataURL"),
  s64: z.string().regex(PNG_DATA_URL, "64px 头像必须是 PNG dataURL"),
  s128: z.string().regex(PNG_DATA_URL, "128px 头像必须是 PNG dataURL"),
});
export type AvatarUploadInput = z.infer<typeof AvatarUploadInput>;

/** 上传结果只回内容 id；三张图已经落盘，渲染器用 avatarUrl 取图 */
export const AvatarUploadResult = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
});
export type AvatarUploadResult = z.infer<typeof AvatarUploadResult>;

/** 头像只提供三档：界面按最近的一档取图，不做任意尺寸缩放 */
export const AVATAR_SIZES = [32, 64, 128] as const;
export type AvatarSize = (typeof AVATAR_SIZES)[number];
