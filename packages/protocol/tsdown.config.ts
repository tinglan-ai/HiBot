import { defineConfig } from "tsdown";

export default defineConfig({
  // 两个入口：主入口带 zod（宿主/工具用），pure 子路径不带（渲染器用，省首屏 50KB）。
  // 一定要分开出文件——z.object(...) 是 impure call，rollup 保不住顶层 schema，
  // 只要渲染器 import 主入口里任何一个值，整条 zod 运行时都会跟进来。
  entry: ["src/index.ts", "src/pure.ts"],
  format: ["esm"],
  platform: "neutral",
  target: "es2023",
  dts: true,
  clean: true,
  external: ["zod"],
});
