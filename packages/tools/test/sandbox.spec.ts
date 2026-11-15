import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { canonicalize, hitsDenyDir, isInside, looksLikeSecret, resolveInWorkspace } from "../src/sandbox.js";

const root = mkdtempSync(join(tmpdir(), "hibot-sandbox-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("路径沙箱", () => {
  it("工作区内的路径判定为内部", () => {
    expect(isInside(root, join(root, "a", "b.txt"))).toBe(true);
  });

  it("前缀相同的兄弟目录不算内部（D:/work 不包含 D:/workspace）", () => {
    // 用真实目录验证：否则 canonicalize 会退化成字符串比对
    const sibling = root + "-sibling";
    mkdirSync(sibling, { recursive: true });
    try {
      expect(isInside(root, sibling)).toBe(false);
    } finally {
      rmSync(sibling, { recursive: true, force: true });
    }
  });

  it(".. 逃逸被识别为外部", () => {
    expect(isInside(root, join(root, "..", "escape.txt"))).toBe(false);
  });

  it("符号链接逃逸被识别为外部", () => {
    const outside = mkdtempSync(join(tmpdir(), "hibot-outside-"));
    const link = join(root, "link-out");
    try {
      symlinkSync(outside, link, "dir");
      expect(isInside(root, join(link, "x.txt"))).toBe(false);
    } finally {
      rmSync(link, { force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("不存在的文件也能解析（写新文件场景）", () => {
    const p = join(root, "new-dir", "new.txt");
    expect(canonicalize(p).toLowerCase()).toContain("new-dir");
  });

  it(".git 目录命中禁读清单", () => {
    mkdirSync(join(root, ".git"), { recursive: true });
    expect(hitsDenyDir(join(root, ".git", "config"))).toBe(true);
  });

  it("密钥文件被识别", () => {
    expect(looksLikeSecret(join(root, ".env"))).toBe(true);
    expect(looksLikeSecret(join(root, ".env.local"))).toBe(true);
    expect(looksLikeSecret(join(root, "id_rsa"))).toBe(true);
    expect(looksLikeSecret(join(root, "certs", "a.pem"))).toBe(true);
    expect(looksLikeSecret(join(root, "notes.md"))).toBe(false);
  });

  it("常见凭据文件也在密钥黑名单里", () => {
    for (const path of [
      ".npmrc",
      ".git-credentials",
      ".netrc",
      ".pypirc",
      ".aws/credentials",
      ".docker/config.json",
      "credentials.json",
      "auth.json",
    ]) {
      expect(looksLikeSecret(join(root, path)), path).toBe(true);
    }
    // 相对路径也要认：模型可能直接给这种写法
    expect(looksLikeSecret(".aws/credentials")).toBe(true);
    expect(looksLikeSecret(".docker/config.json")).toBe(true);
  });

  it("相对路径以工作区为基准", () => {
    expect(resolveInWorkspace(root, "a.txt")).toBe(join(root, "a.txt"));
  });
});
