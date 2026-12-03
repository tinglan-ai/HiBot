#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const desktop = path.join(root, "apps", "desktop");
const dist = path.join(desktop, "dist");
const unpacked = path.join(dist, "win-unpacked");
const archive = path.join(unpacked, "resources", "app.asar");
const sevenZip = path.join(root, "scripts", "vendor", "7za.exe");
const started = Date.now();

if (process.argv.includes("--help")) {
  console.log("Usage: pnpm package:portable [--build] [--channel stable|beta]");
  console.log("Packages apps/desktop/dist/win-unpacked into an unsigned portable ZIP.");
  console.log("Stable writes latest-portable.yml. Beta writes latest-portable-beta.yml.");
  console.log("Pass --build to build workspace packages and win-unpacked first.");
  process.exit(0);
}

const channelIndex = process.argv.indexOf("--channel");
const channel = channelIndex < 0 ? "stable" : process.argv[channelIndex + 1];
if (channel !== "stable" && channel !== "beta") {
  console.error("Portable packaging failed: --channel must be stable or beta.");
  process.exit(1);
}

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}`);
}

function sizeOf(directory) {
  let size = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    size += entry.isDirectory() ? sizeOf(fullPath) : statSync(fullPath).size;
  }
  return size;
}

try {
  if (process.argv.includes("--build")) {
    run("pnpm", ["-r", "--filter", "./packages/**", "build"]);
    run("pnpm", ["--filter", "@hibot/desktop", "build"]);
    run("pnpm", ["exec", "electron-builder", "--win", "--dir"], desktop);
  }

  if (!existsSync(unpacked)) throw new Error("win-unpacked not found. Run pnpm package:portable --build first.");
  if (!existsSync(archive)) throw new Error("resources/app.asar not found in win-unpacked.");
  if (!existsSync(sevenZip)) throw new Error(`Bundled 7za.exe not found: ${sevenZip}`);

  run(process.execPath, [path.join(root, "scripts", "verify-package.mjs"), "--asar", archive]);

  const desktopPackage = JSON.parse(readFileSync(path.join(desktop, "package.json"), "utf8"));
  const output = path.join(dist, `HiBot-${desktopPackage.version}-win-x64-portable.zip`);
  await mkdir(dist, { recursive: true });
  rmSync(output, { force: true });
  execFileSync(sevenZip, ["a", "-tzip", "-mx=7", "-mmt=on", "-y", output, "*"], {
    cwd: unpacked,
    stdio: "inherit",
  });

  const zipSize = statSync(output).size;
  const unpackedSize = sizeOf(unpacked);
  const sha256 = createHash("sha256").update(readFileSync(output)).digest("hex");
  const sha512 = createHash("sha512").update(readFileSync(output)).digest("base64");
  const manifestName = channel === "stable" ? "latest-portable.yml" : "latest-portable-beta.yml";
  const manifest = path.join(dist, manifestName);
  writeFileSync(
    manifest,
    [
      `version: ${desktopPackage.version}`,
      `path: ${path.basename(output)}`,
      `sha512: ${sha512}`,
      `size: ${zipSize}`,
      `releaseDate: ${new Date().toISOString()}`,
      "",
    ].join("\n"),
    "utf8",
  );
  console.log(`ZIP: ${output}`);
  console.log(`ZIP size: ${(zipSize / 1024 / 1024).toFixed(1)} MB`);
  console.log(`win-unpacked size: ${(unpackedSize / 1024 / 1024).toFixed(1)} MB`);
  console.log(`Elapsed: ${((Date.now() - started) / 1000).toFixed(1)} s`);
  console.log(`SHA-256: ${sha256}`);
  console.log(`Manifest: ${manifest}`);
} catch (error) {
  console.error(`Portable packaging failed: ${error.message}`);
  process.exitCode = 1;
}
