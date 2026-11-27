/**
 * 手写 zip（只支持 stored，也就是不压缩）。
 *
 * 为什么不装依赖、也不自己写 deflate：诊断包里全是 JSON 与日志文本，一张截图都没有，
 * 压不压缩对体积影响在几百 KB 量级；而手写 deflate 要上千行、边界条件极多，写错了
 * 只会在用户那边解不开。stored 模式的 zip 只有三段固定结构（本地头 + 中央目录 + EOCD），
 * 一百多行就能写对，还能直接用系统自带的 tar / 资源管理器验证。
 */

/** IEEE 802.3 的多项式 0xEDB88320 查表：逐位算也行，但日志可能有几 MB，查表快一个数量级 */
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

/**
 * CRC32（zip 里每个文件都要带一个，解压端拿它校验数据没坏）。
 *
 * 返回无符号 32 位整数：内部全程按有符号 32 位算，最后 `>>> 0` 归一，
 * 否则 0xCBF43926 会以 -873187034 的样子出现，测试与写进 zip 的字节都对不上。
 */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index] ?? 0;
    crc = ((crc >>> 8) ^ (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  /** 包内路径，用 / 分隔 */
  name: string;
  data: Uint8Array;
}

const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;
const EOCD_SIZE = 22;
/** 通用位 bit 11：文件名按 UTF-8 解释。不置位时中文名会按 CP437 解出乱码 */
const FLAG_UTF8 = 0x0800;
const METHOD_STORED = 0;
const VERSION_NEEDED = 20;
const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;

/**
 * 固定的修改时间：2020-01-01 00:00。
 *
 * 用固定值而不是"现在"：同样的输入必须产出同样的字节，否则测试没法比、两次导出的包
 * 也没法用哈希判断"内容到底变没变"。DOS 时间从 1980 年起算，2020 是个安全的下界。
 */
const DOS_TIME = 0;
const DOS_DATE = ((2020 - 1980) << 9) | (1 << 5) | 1;

const ENCODER = new TextEncoder();

interface PreparedEntry {
  name: Uint8Array;
  data: Uint8Array;
  crc: number;
}

/**
 * 按顺序拼出一个完整的 zip 字节流。
 *
 * 结构（每一段都是小端）：
 *   1. 每个文件：本地文件头 30B + 文件名 + 数据
 *   2. 中央目录：每个文件 46B + 文件名（偏移量 1 里每个文件开头的位置）
 *   3. EOCD 22B：中央目录的位置与大小、文件数
 */
export function createZip(entries: readonly ZipEntry[]): Uint8Array {
  // EOCD 里文件数只有 16 位。诊断包永远只有几十个文件，撞上这个上限说明调用方拼错了东西
  if (entries.length > 0xffff) throw new Error("zip 里的文件数超过 65535");

  const prepared: PreparedEntry[] = entries.map((entry) => {
    const name = ENCODER.encode(entry.name);
    if (name.length > 0xffff) throw new Error(`文件名太长（zip 头里的长度字段只有 16 位）：${entry.name}`);
    return { name, data: entry.data, crc: crc32(entry.data) };
  });

  let total = EOCD_SIZE;
  for (const item of prepared) {
    total += LOCAL_HEADER_SIZE + item.name.length + item.data.length;
    total += CENTRAL_HEADER_SIZE + item.name.length;
  }

  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  const offsets: number[] = [];
  let at = 0;

  for (const item of prepared) {
    offsets.push(at);
    view.setUint32(at, LOCAL_SIGNATURE, true);
    view.setUint16(at + 4, VERSION_NEEDED, true);
    view.setUint16(at + 6, FLAG_UTF8, true);
    view.setUint16(at + 8, METHOD_STORED, true);
    view.setUint16(at + 10, DOS_TIME, true);
    view.setUint16(at + 12, DOS_DATE, true);
    view.setUint32(at + 14, item.crc, true);
    view.setUint32(at + 18, item.data.length, true);
    view.setUint32(at + 22, item.data.length, true);
    view.setUint16(at + 26, item.name.length, true);
    view.setUint16(at + 28, 0, true);
    at += LOCAL_HEADER_SIZE;
    out.set(item.name, at);
    at += item.name.length;
    out.set(item.data, at);
    at += item.data.length;
  }

  const centralStart = at;
  for (let index = 0; index < prepared.length; index += 1) {
    const item = prepared[index];
    if (item === undefined) continue;
    view.setUint32(at, CENTRAL_SIGNATURE, true);
    view.setUint16(at + 4, VERSION_NEEDED, true);
    view.setUint16(at + 6, VERSION_NEEDED, true);
    view.setUint16(at + 8, FLAG_UTF8, true);
    view.setUint16(at + 10, METHOD_STORED, true);
    view.setUint16(at + 12, DOS_TIME, true);
    view.setUint16(at + 14, DOS_DATE, true);
    view.setUint32(at + 16, item.crc, true);
    view.setUint32(at + 20, item.data.length, true);
    view.setUint32(at + 24, item.data.length, true);
    view.setUint16(at + 28, item.name.length, true);
    view.setUint16(at + 30, 0, true);
    view.setUint16(at + 32, 0, true);
    view.setUint16(at + 34, 0, true);
    view.setUint16(at + 36, 0, true);
    view.setUint32(at + 38, 0, true);
    view.setUint32(at + 42, offsets[index] ?? 0, true);
    at += CENTRAL_HEADER_SIZE;
    out.set(item.name, at);
    at += item.name.length;
  }

  const centralSize = at - centralStart;
  view.setUint32(at, EOCD_SIGNATURE, true);
  view.setUint16(at + 4, 0, true);
  view.setUint16(at + 6, 0, true);
  view.setUint16(at + 8, prepared.length, true);
  view.setUint16(at + 10, prepared.length, true);
  view.setUint32(at + 12, centralSize, true);
  view.setUint32(at + 16, centralStart, true);
  view.setUint16(at + 20, 0, true);

  return out;
}
