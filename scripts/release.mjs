#!/usr/bin/env node
/**
 * 版本管理。
 *
 * 这个仓库有三套版本号（应用 SemVer / 数据 schema / 插件 API，见《30-工程/04》§6），
 * 其中**只有应用 SemVer 需要人来改**。这个脚本只管它，另外两套各由 migrations 与
 * 插件接口决定，脚本只检查有没有明显的不一致。
 *
 * 版本真相源是 apps/desktop/package.json：主程序 app.getVersion() 读的就是它。
 * 根 package.json 的 version 跟着改（workspace 元数据，不参与运行时）。
 *
 * 刻意**不自动 commit / tag**：发版是要人看一眼的，脚本只把文件改好、
 * 把下一步命令打出来。
 *
 * 用法：
 *   node scripts/release.mjs --check            # 校验版本一致性，不改任何东西
 *   node scripts/release.mjs --bump patch       # 0.1.0 → 0.1.1
 *   node scripts/release.mjs --bump minor       # 0.1.0 → 0.2.0
 *   node scripts/release.mjs --bump major       # 0.1.0 → 1.0.0
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const DESKTOP_PKG = path.join(ROOT, "apps", "desktop", "package.json");
const ROOT_PKG = path.join(ROOT, "package.json");
const CHANGELOG = path.join(ROOT, "CHANGELOG.md");

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function git(args) {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

function currentVersion() {
  const version = readJson(DESKTOP_PKG).version;
  if (typeof version !== "string" || !SEMVER.test(version)) {
    console.error(`apps/desktop/package.json 的 version 不是 X.Y.Z：${String(version)}`);
    process.exit(1);
  }
  return version;
}

function bump(version, kind) {
  const [, major, minor, patch] = SEMVER.exec(version);
  const nums = [Number(major), Number(minor), Number(patch)];
  if (kind === "major") return `${nums[0] + 1}.0.0`;
  if (kind === "minor") return `${nums[0]}.${nums[1] + 1}.0`;
  if (kind === "patch") return `${nums[0]}.${nums[1]}.${nums[2] + 1}`;
  console.error("--bump 只认 patch / minor / major");
  process.exit(1);
}

/** 检查三件事：版本一致、tag 有没有打过、工作区干不干净 */
function check() {
  const version = currentVersion();
  const rootVersion = readJson(ROOT_PKG).version;
  const problems = [];

  if (rootVersion !== version) {
    problems.push(`根 package.json 是 ${rootVersion}，apps/desktop 是 ${version}（改版本时两边要一起动）`);
  }

  const tags = git(["tag", "--list", "v*", "--sort=-v:refname"]).split("\n").filter(Boolean);
  const latestTag = tags[0] ?? null;
  if (latestTag === `v${version}`) {
    problems.push(`v${version} 这个 tag 已经存在了。发新版要先 bump`);
  } else if (latestTag === null) {
    // 一个 tag 都没有不算错，只是提醒：更新清单里"当前版本"要能对得上
    console.log("提示：仓库还没有任何 v* tag，首个版本打完 tag 后更新服务器才能对版本。");
  }

  const dirty = git(["status", "--porcelain"]);
  if (dirty !== "") {
    const count = dirty.split("\n").length;
    problems.push(`工作区有 ${count} 个改动未提交。发版前先提交，否则 tag 会指向一个不含这些改动的提交`);
  }

  if (problems.length === 0) {
    console.log(`版本一致：${version}（最近的 tag：${latestTag ?? "无"}）`);
    return 0;
  }
  for (const problem of problems) console.error(`！${problem}`);
  return 1;
}

function writeChangelog(version, previous) {
  const date = new Date().toISOString().slice(0, 10);
  const range = `v${previous}..HEAD`;
  const log = git(["log", "--oneline", "--no-merges", range]);
  const commits = log === "" ? [] : log.split("\n");
  const lines = commits.map((line) => {
    const match = /^[0-9a-f]+ (.*)$/.exec(line);
    return `- ${match?.[1] ?? line}`;
  });

  const entry = [
    `## [${version}] - ${date}`,
    "",
    ...(lines.length === 0 ? ["- （这一版没有新提交）"] : lines),
    "",
  ].join("\n");

  const header = "# 变更记录\n\n每一版写给用户看的变化。\n\n";
  if (!existsSync(CHANGELOG)) {
    writeFileSync(CHANGELOG, `${header}${entry}`, "utf8");
  } else {
    const existing = readFileSync(CHANGELOG, "utf8");
    const withoutHeader = existing.startsWith(header) ? existing.slice(header.length) : existing;
    writeFileSync(CHANGELOG, `${header}${entry}\n${withoutHeader}`, "utf8");
  }
}

const argv = process.argv.slice(2);

if (argv.includes("--check")) {
  process.exit(check());
}

const bumpIndex = argv.indexOf("--bump");
if (bumpIndex === -1) {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0].split("/**")[1] ?? "");
  console.error("用法：node scripts/release.mjs --check | --bump patch|minor|major");
  process.exit(1);
}

const kind = argv[bumpIndex + 1];
const previous = currentVersion();
const next = bump(previous, kind);

if (check() === 0) {
  // 一致才允许继续；不一致时上面的 check 已经把原因打出来了
} else {
  console.error("");
  console.error("先解决上面的问题再 bump（或者你确定要继续，手工改两个 package.json）。");
  process.exit(1);
}

for (const file of [DESKTOP_PKG, ROOT_PKG]) {
  const pkg = readJson(file);
  pkg.version = next;
  writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
}

writeChangelog(next, previous);

console.log(`版本 ${previous} → ${next}`);
console.log("");
console.log("下一步（这些要你自己跑，脚本不替你提交）：");
console.log("  1. 补一下 CHANGELOG.md 里的条目（现在是 git log 的草稿）");
console.log("  2. corepack pnpm -r test && corepack pnpm lint");
console.log("  3. git add -A && git commit -m \"chore(release): v" + next + "\"");
console.log(`  4. git tag v${next}`);
console.log("  5. node scripts/pack-setup.mjs --pack   # 出安装包");
console.log("  6. 按发布清单上传安装包与 latest.yml（见《30-工程/04》§7）");
