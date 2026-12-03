import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validatePortableZip } from "../src/update-zip.js";

const dirs: string[] = [];

function archive(version: string): Buffer {
  const packageJson = Buffer.from(JSON.stringify({ version }));
  const header = Buffer.from(JSON.stringify({ files: { "package.json": { offset: "0", size: packageJson.length } } }));
  const pickle = Buffer.alloc(8);
  pickle.writeUInt32LE(header.length + 4, 0);
  pickle.writeUInt32LE(header.length, 4);
  return Buffer.concat([pickle, header, packageJson]);
}

function zip(entries: Array<{ name: string; contents?: Buffer }>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const contents = entry.contents ?? Buffer.from("x");
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt32LE(contents.length, 18);
    head.writeUInt32LE(contents.length, 22);
    head.writeUInt16LE(name.length, 26);
    local.push(head, name, contents);
    const row = Buffer.alloc(46);
    row.writeUInt32LE(0x02014b50, 0);
    row.writeUInt16LE(20, 4);
    row.writeUInt16LE(20, 6);
    row.writeUInt32LE(contents.length, 20);
    row.writeUInt32LE(contents.length, 24);
    row.writeUInt16LE(name.length, 28);
    row.writeUInt32LE(offset, 42);
    central.push(row, name);
    offset += head.length + name.length + contents.length;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, centralBytes, end]);
}

function fixture(entries: Array<{ name: string; contents?: Buffer }>): string {
  const dir = mkdtempSync(join(tmpdir(), "hibot-update-zip-"));
  dirs.push(dir);
  const path = join(dir, "update.zip");
  writeFileSync(path, zip(entries));
  return path;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("validatePortableZip", () => {
  it("checks portable files and ASAR package version", async () => {
    const entries = [{ name: "HiBot.exe" }, { name: "resources/app.asar", contents: archive("1.0.0") }];
    expect(await validatePortableZip(fixture(entries), "1.0.0")).toMatchObject({ ok: true });
    expect(await validatePortableZip(fixture([{ ...entries[0]! }, { ...entries[1]!, contents: archive("0.9.0") }]), "1.0.0")).toMatchObject({ ok: false });
  });

  it("rejects traversal, duplicate entries, and incomplete layouts", async () => {
    const asar = { name: "resources/app.asar", contents: archive("1.0.0") };
    expect(await validatePortableZip(fixture([{ name: "../escape" }, { name: "HiBot.exe" }, asar]), "1.0.0")).toMatchObject({ ok: false });
    expect(await validatePortableZip(fixture([{ name: "HiBot.exe" }, { name: "HiBot.exe" }, asar]), "1.0.0")).toMatchObject({ ok: false });
    expect(await validatePortableZip(fixture([{ name: "HiBot.exe" }]), "1.0.0")).toMatchObject({ ok: false });
  });
});
