import { deflateRawSync } from "node:zlib";

function u16(value: number): Buffer {
  const result = Buffer.alloc(2);
  result.writeUInt16LE(value);
  return result;
}

function u32(value: number): Buffer {
  const result = Buffer.alloc(4);
  result.writeUInt32LE(value);
  return result;
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function asar(version: string): Buffer {
  const packageJson = Buffer.from(JSON.stringify({ version }));
  const header = Buffer.from(JSON.stringify({ files: { "package.json": { offset: "0", size: packageJson.length } } }));
  return Buffer.concat([u32(header.length + 8), u32(header.length), header, packageJson]);
}

export function portableZip(version: string): Buffer {
  const files = [
    ["HiBot.exe", Buffer.from(`fake executable ${version}`)],
    ["resources/app.asar", asar(version)],
  ];
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const [name, contents] of files) {
    const filename = Buffer.from(name);
    const compressed = deflateRawSync(contents);
    const crc = crc32(contents);
    const localHeader = Buffer.concat([
      u32(0x04034b50), u16(20), u16(0), u16(8), u16(0), u16(0), u32(crc),
      u32(compressed.length), u32(contents.length), u16(filename.length), u16(0), filename,
    ]);
    local.push(localHeader, compressed);
    central.push(Buffer.concat([
      u32(0x02014b50), u16(20), u16(20), u16(0), u16(8), u16(0), u16(0), u32(crc),
      u32(compressed.length), u32(contents.length), u16(filename.length), u16(0), u16(0),
      u16(0), u16(0), u32(0), u32(offset), filename,
    ]));
    offset += localHeader.length + compressed.length;
  }

  const centralDirectory = Buffer.concat(central);
  const end = Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length),
    u32(centralDirectory.length), u32(offset), u16(0),
  ]);
  return Buffer.concat([...local, centralDirectory, end]);
}
