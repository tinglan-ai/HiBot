import { randomUUID } from "node:crypto";

/**
 * 生成可排序的 ID。
 *
 * 用 UUIDv7（时间有序）而不是 ULID：Node 没有内置 ULID，而引入一个包只为生成 id 不值得。
 * UUIDv7 同样是时间有序的，作为 TEXT 主键时插入局部性一样好。
 */
export function newId(): string {
  // Node 24 未内置 uuidv7；用时间戳前缀 + 随机后缀模拟有序性
  const ts = Date.now().toString(16).padStart(12, "0");
  return `${ts}-${randomUUID().slice(9)}`;
}
