#!/usr/bin/env node
/**
 * 生成 verify-package.mjs 自测用的最小 asar（三个，每个几 KB）。
 *
 * 为什么要自己按格式写而不是用 @electron/asar：那个包只躺在 electron-builder 的嵌套依赖里，
 * 仓库根 require 不到（校验脚本自己就是为这个才写了手写读头那条路）。fixture 也不能是
 * "只有我校验脚本能读、别人读不了"的私货，所以格式按官方实现来，并可以用下面这条命令交叉验证：
 *   node -e "console.log(require('<@electron/asar 的绝对路径>').listPackage('<fixture>'))"
 *
 * 三个 fixture 各守一条红线：
 *   mini.asar          合规产物 → 校验必须通过
 *   mini-with-map.asar 多一个 .map（本轮真实翻车场景：files 顺序被调过）→ 必须红
 *   mini-thin.asar     排除写过头（dist / migrations 一起没了）→ 必须红
 *
 * 改了任何包的入口路径（package.json 的 main / exports）就重跑本脚本，否则 mini.asar
 * 会跟不上真实的入口判据。
 *
 * 跑：node scripts/fixtures/make-fixtures.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const PACKAGES = ['host', 'store', 'protocol', 'tools', 'llm'];
// 与 verify-package.mjs 的下限同一个数（那里是判据，这里是造出来的量）。
const MIGRATIONS = 19;

const align4 = (n) => (n + 3) & ~3;

/** 按 asar 格式拼字节：8 字节前缀 + 头部 pickle + 数据区。 */
function encodeAsar(entries) {
  const header = { files: {} };
  const chunks = [];
  let offset = 0;
  for (const [filePath, content] of entries) {
    const buffer = Buffer.from(content, 'utf8');
    const parts = filePath.split('/');
    let node = header;
    for (const part of parts.slice(0, -1)) {
      node.files[part] ??= { files: {} };
      node = node.files[part];
    }
    // offset 相对数据区起点（= 8 + 头部长度），asar 读文件时就是这么加的。
    node.files[parts.at(-1)] = { size: buffer.length, offset: String(offset) };
    chunks.push(buffer);
    offset += buffer.length;
  }

  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const picklePayload = 4 + align4(json.length); // [u32 字符串长度][JSON][补齐到 4]
  const headerBuf = Buffer.alloc(4 + picklePayload);
  headerBuf.writeUInt32LE(picklePayload, 0);
  headerBuf.writeUInt32LE(json.length, 4);
  json.copy(headerBuf, 8);

  const prefix = Buffer.alloc(8);
  prefix.writeUInt32LE(4, 0); // "size pickle" 的 payload 恒为 4 字节
  prefix.writeUInt32LE(headerBuf.length, 4);
  return Buffer.concat([prefix, headerBuf, ...chunks]);
}

/** 五个包的入口路径：从各自 package.json 推，规则与 verify-package.mjs 的 entryPaths 一致。 */
function entryPaths() {
  return PACKAGES.map((name) => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'packages', name, 'package.json'), 'utf8'));
    const dot = pkg.exports?.['.'];
    const main = typeof dot === 'string' ? dot : (dot?.default ?? pkg.main);
    return { name, path: 'node_modules/@hibot/' + name + '/' + String(main).replace(/^\.\//, '') };
  });
}

function baseEntries() {
  const entries = [
    ['package.json', '{"name":"@hibot/desktop","main":"./out/main/index.js"}'],
    ['out/main/index.js', 'console.log("hibot");'],
    ['out/preload/index.js', '// preload'],
    ['out/renderer/index.html', '<!doctype html>'],
    ['out/renderer/assets/index-abc123.js', 'console.log(1);'],
  ];
  for (const entry of entryPaths()) {
    entries.push([entry.path, '// ' + entry.name + ' entry']);
    entries.push(['node_modules/@hibot/' + entry.name + '/package.json', '{"name":"@hibot/' + entry.name + '"}']);
  }
  for (let i = 1; i <= MIGRATIONS; i++) {
    entries.push(['node_modules/@hibot/store/migrations/' + String(i).padStart(4, '0') + '_fixture.sql', '-- fixture']);
  }
  return entries;
}

const fixtures = [
  // 合规：.map 为 0、@hibot/*/src 为 0、入口齐、迁移够
  ['mini.asar', baseEntries()],
  // 真翻车：多一个 .map（有 sourcesContent 的那种）
  ['mini-with-map.asar', [...baseEntries(), ['out/renderer/assets/index-abc123.js.map', '{"version":3,"sourcesContent":["secret"]}']]],
  // 排除写过头：源码是干净了，但 dist 与 migrations 也一起没了
  ['mini-thin.asar', [['package.json', '{"name":"@hibot/desktop"}'], ['out/main/index.js', 'console.log("hibot");']]],
];

for (const [name, entries] of fixtures) {
  const target = path.join(HERE, name);
  writeFileSync(target, encodeAsar(entries));
  console.log(name + '  ' + entries.length + ' 个文件');
}
