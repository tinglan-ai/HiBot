#!/usr/bin/env node
/**
 * 校验打包出来的 asar：里面没有源码，且"排除"没写过头把运行时也排掉。
 *
 * 为什么要有它：electron-builder 的 files 是**有序**数组，排除必须写在包含之后。
 * 谁调一下顺序，2.1MB 的 sourcesContent 和整套 @hibot 包的源码就会静默塞回包里，
 * 而没有任何东西会红。文档里那段 node -e 靠人记得跑，这个脚本能被 CI 直接调用。
 *
 * 用法：
 *   node scripts/verify-package.mjs                   # 自动找 apps/desktop/dist 下的 app.asar
 *   node scripts/verify-package.mjs --asar <path>      # 校验指定的 asar
 *   node scripts/verify-package.mjs --selftest         # 自测：三个 fixture 里"该过的过、该红的红"
 *
 * 退出码：0 = 全部判据通过；1 = 任一判据不满足、还没打包，或自测不符合预期。
 */
import { createRequire } from 'node:module';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const DESKTOP_DIR = path.join(REPO_ROOT, 'apps', 'desktop');
const DIST_DIR = path.join(DESKTOP_DIR, 'dist');

// 运行时依赖必须齐的五个包。少一个，装到用户机器上 require 直接抛，本地 dev 却一切正常。
const PACKAGES = ['host', 'store', 'protocol', 'tools', 'llm'];
// 迁移文件数量的下限。排除写过头最典型的翻车方式就是 store 的 migrations 被连带排掉
// （它和 src 在同一个包目录里），那时应用起不来、库也建不出来。只卡下限不卡等号：
// 以后加迁移不用回来改这个数。
const MIN_MIGRATIONS = 19;

/**
 * electron-builder 的产物位置不止一种：--dir 出的是 dist/win-unpacked/resources/app.asar，
 * 安装包解开后是 <解包目录>/resources/app.asar。按文件名递归找，不写死层级。
 */
function findArchives(dir) {
  const found = [];
  const walk = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return; // dist 还没出来，交给调用方报"还没打包"
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name === 'app.asar') found.push(full);
    }
  };
  walk(dir);
  return found;
}

/**
 * @electron/asar 只躺在 electron-builder 的嵌套依赖里（pnpm 的 .pnpm 目录），
 * 仓库根 require('@electron/asar') 通常失败。所以两条路都实现：
 * 能加载就用官方实现（asar 格式若再演进，跟着它走不会错），不能就退回手写。
 * 现在这个仓库就是"不能"的那种，手写那条路才是实际执行的路径——它必须自己也对。
 * 两条路都只解析头部，之后的判据共用一份代码，所以"用哪条路"不影响结论。
 */
function loadAsarLib() {
  const bases = [path.join(REPO_ROOT, 'package.json'), path.join(DESKTOP_DIR, 'package.json')];
  for (const base of bases) {
    try {
      return createRequire(base)('@electron/asar');
    } catch {
      // 换下一个位置
    }
  }
  return null;
}

/**
 * 手写读 asar 头（只读头，不读内容——判据只需要路径清单）。格式：
 *   [0,4)   u32 恒为 4（"size pickle" 的 payload 长度）
 *   [4,8)   u32 头部 pickle 的总长度 N
 *   [8,8+N) 头部 pickle：[u32 payload 长度][u32 JSON 字节数][JSON]（按 4 字节对齐）
 * 数据区从 8+N 开始，文件条目的 offset 相对这个位置。
 */
function readHeaderManually(file) {
  const buf = readFileSync(file);
  if (buf.length < 16) throw new Error('不是 asar：文件太小');
  const headerSize = buf.readUInt32LE(4);
  const headerBuf = buf.subarray(8, 8 + headerSize);
  if (headerBuf.length < headerSize) throw new Error('不是 asar：头部被截断');
  const jsonLength = headerBuf.readUInt32LE(4);
  return JSON.parse(headerBuf.subarray(8, 8 + jsonLength).toString('utf8'));
}

/** 把头部目录树摊平成 a/b/c.js 形式的路径清单，分隔符统一成 /（Windows 上也一样）。 */
function flatten(header) {
  const paths = [];
  const walk = (node, prefix) => {
    for (const [name, meta] of Object.entries(node.files ?? {})) {
      const current = prefix === '' ? name : prefix + '/' + name;
      if (meta.files) walk(meta, current);
      else paths.push(current);
    }
  };
  walk(header, '');
  return paths;
}

function readFileList(file, lib) {
  const header = lib ? lib.getRawHeader(file).header : readHeaderManually(file);
  return flatten(header);
}

/**
 * 五个包在 asar 里的入口路径。从各自 package.json 的 exports["."].default / main 推，
 * 不写死文件名：入口改名时这里跟着走，校验不会变成"还在检查一个不存在的文件"。
 */
function entryPaths() {
  return PACKAGES.map((name) => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'packages', name, 'package.json'), 'utf8'));
    const dot = pkg.exports?.['.'];
    const entryPath = typeof dot === 'string' ? dot : (dot?.default ?? pkg.main);
    return { name, path: 'node_modules/@hibot/' + name + '/' + String(entryPath).replace(/^\.\//, '') };
  });
}

/** 只看数字和问题清单，不打印——自测要靠同一套判据跑 fixture。 */
function evaluate(file, lib) {
  const paths = readFileList(file, lib);
  const present = new Set(paths);
  const entries = entryPaths();
  const missing = entries.filter((entry) => !present.has(entry.path));
  const maps = paths.filter((item) => item.endsWith('.map'));
  const sources = paths.filter((item) => /^node_modules\/@hibot\/[^/]+\/src\//.test(item));
  const migrations = paths.filter((item) => /^node_modules\/@hibot\/store\/migrations\/[^/]+\.sql$/.test(item));

  const problems = [];
  if (maps.length > 0) {
    problems.push({
      text: '夹带了 ' + maps.length + ' 个 .map：检查 electron-builder.yml 的 files 顺序——排除（! 开头）必须写在包含之后。',
      samples: maps,
    });
  }
  if (sources.length > 0) {
    problems.push({
      text: '夹带了 ' + sources.length + ' 个 @hibot 包的源码：同上，排除被后面的规则覆盖了。',
      samples: sources,
    });
  }
  if (missing.length > 0) {
    problems.push({
      text: '运行时入口缺失 ' + missing.length + ' 个：排除写过头了，装到用户机器上会 require 失败。',
      samples: missing.map((entry) => entry.path),
    });
  }
  if (migrations.length < MIN_MIGRATIONS) {
    problems.push({
      text: '只找到 ' + migrations.length + ' 个迁移文件（下限 ' + MIN_MIGRATIONS + '）：store 的 migrations 被连带排掉了？',
      samples: [],
    });
  }

  return {
    bytes: statSync(file).size,
    files: paths.length,
    maps: maps.length,
    sources: sources.length,
    migrations: migrations.length,
    entries: entries.length - missing.length,
    entryTotal: entries.length,
    problems,
  };
}

// 中文字符占两列，否则表格在 Windows 终端里对不齐。
const displayWidth = (text) =>
  [...text].reduce((sum, char) => sum + (char.codePointAt(0) > 0x2e80 ? 2 : 1), 0);

function printTable(rows) {
  const all = [['指标', '实测', '判据', '结果'], ...rows];
  const widths = [0, 1, 2, 3].map((column) => Math.max(...all.map((row) => displayWidth(row[column]))));
  for (const row of all) {
    console.log(row.map((cell, column) => cell + ' '.repeat(widths[column] - displayWidth(cell))).join('  ').trimEnd());
  }
}

const mark = (ok) => (ok ? '✓' : '✗');

function report(file, lib, result) {
  console.log('asar：' + path.relative(REPO_ROOT, file));
  console.log('读头：' + (lib ? '@electron/asar（官方实现）' : '手写（@electron/asar 不可用）'));
  console.log('');
  printTable([
    ['app.asar 字节', result.bytes.toLocaleString('en-US'), '—', ''],
    ['asar 内文件数', String(result.files), '—', ''],
    ['.map 命中数', String(result.maps), '= 0', mark(result.maps === 0)],
    ['@hibot 源码命中数', String(result.sources), '= 0', mark(result.sources === 0)],
    ['@hibot 入口命中数', result.entries + '/' + result.entryTotal, '= ' + result.entryTotal + '/' + result.entryTotal, mark(result.entries === result.entryTotal)],
    ['@hibot/store/migrations/*.sql', String(result.migrations), '>= ' + MIN_MIGRATIONS, mark(result.migrations >= MIN_MIGRATIONS)],
  ]);
  console.log('');

  if (result.problems.length === 0) {
    console.log('通过：asar 里没有 .map、没有 @hibot 包的源码，五个包的入口与迁移文件都在。');
    return;
  }
  console.error('不通过：');
  for (const problem of result.problems) {
    console.error('  ✗ ' + problem.text);
    for (const sample of problem.samples.slice(0, 5)) console.error('    · ' + sample);
    if (problem.samples.length > 5) console.error('    · …还有 ' + (problem.samples.length - 5) + ' 个');
  }
}

/**
 * 自测：拿 fixtures 里三个 asar 跑同一套判据，断言"该过的过、该红的红"。
 * 为什么要它：这段逻辑是"解析二进制头部 + 四条正则"，改它的时候没人会手工去打包一次来回归；
 * 而仓库没有给 scripts/ 用的 node 测试 runner，为一个校验引一个 runner 不划算——
 * 这里要验的只有"退出码对不对"。
 */
function selftest(lib) {
  const cases = [
    ['mini.asar', true], // 合规产物
    ['mini-with-map.asar', false], // 夹带 .map：本轮真实翻车场景
    ['mini-thin.asar', false], // 排除写过头：dist 与 migrations 一起没了
  ];
  let failed = 0;
  for (const [name, expectPass] of cases) {
    const result = evaluate(path.join(HERE, 'fixtures', name), lib);
    const passed = result.problems.length === 0;
    if (passed !== expectPass) failed += 1;
    console.log((passed === expectPass ? '✓ ' : '✗ ') + name + '：期望' + (expectPass ? '通过' : '不通过') + '，实际' + (passed ? '通过' : '不通过'));
  }
  console.log(failed === 0 ? '自测通过：' + cases.length + ' 个 fixture 的结论都符合预期。' : '自测失败：' + failed + ' 个 fixture 的结论不符合预期。');
  process.exitCode = failed === 0 ? 0 : 1;
}

function main(argv) {
  const lib = loadAsarLib();

  if (argv.includes('--selftest')) {
    selftest(lib);
    return;
  }

  const flagIndex = argv.indexOf('--asar');
  let target;
  if (flagIndex >= 0) {
    const given = argv[flagIndex + 1];
    if (given === undefined) {
      console.error('--asar 后面要跟一个 asar 路径');
      process.exit(1);
    }
    target = path.resolve(given);
    try {
      statSync(target);
    } catch {
      console.error('不通过：找不到 asar：' + target);
      process.exit(1);
    }
  } else {
    const found = findArchives(DIST_DIR);
    if (found.length === 0) {
      console.error('还没打包：' + path.relative(REPO_ROOT, DIST_DIR) + ' 下没有 app.asar。');
      console.error('先跑 cd apps/desktop && npx electron-builder --dir --win（或 pnpm package:win），再跑本脚本。');
      process.exit(1);
    }
    // 多个产物时校验最新的那个：旧的是上一轮留下的，不该让本次结果变绿或变红。
    found.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    if (found.length > 1) {
      console.log('发现 ' + found.length + ' 个 app.asar，校验最新的一个：');
      for (const item of found) console.log('  · ' + path.relative(REPO_ROOT, item));
      console.log('');
    }
    target = found[0];
  }

  const result = evaluate(target, lib);
  report(target, lib, result);
  process.exitCode = result.problems.length === 0 ? 0 : 1;
}

main(process.argv.slice(2));
