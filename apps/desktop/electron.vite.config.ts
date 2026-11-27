import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      /**
       * 两个入口：
       * - index：主程序（package.json 的 main）
       * - installer：安装器。它不走 package.json，而是由 Setup.exe 解压后
       *   用 `HiBot.exe resources/app.asar/out/main/installer.js --install-mode` 直接启动。
       *   这样安装包不必再塞一份 Electron 运行时（体积只多这几行代码）。
       */
      rollupOptions: {
        input: {
          index: resolve(__dirname, "src/main/index.ts"),
          installer: resolve(__dirname, "src/main/installer/main.ts"),
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, "src/preload/index.ts"),
          installer: resolve(__dirname, "src/preload/installer.ts"),
        },
      },
    },
  },
  renderer: {
    root: resolve(__dirname, "src/renderer"),
    plugins: [react()],
    build: {
      minify: "oxc",
      /**
       * 隐藏式 sourcemap（HIB 渲染器可调试性）。
       *
       * 打开 minify 之后（2026-11-20）首屏 215.9 → 105.7KB gzip，代价是渲染进程一报错，
       * 堆栈只有 `index-xxx.js:1:284517`——这个文件只有一行，等于没有堆栈。
       *
       * 为什么是 "hidden" 而不是 true：true 会在产物末尾写 `//# sourceMappingURL=` 注释，
       * 每个用户的 DevTools 都会因此去拉一份几百 KB 的 map（即使没人看）。
       * hidden 只生成 `.map` 文件、不写注释，符号化由外壳按需做
       * （见 src/main/renderer-stack.ts，用 Node 自带的 module.SourceMap，不装依赖）。
       *
       * 体积：.map 不进首屏（bundle-budget 只数 index.html 引到的 .js），实测首屏不变。
       * 取舍：**有 map、但只有开发/调试路径会用它**。生产（打包后）不做符号化——
       * 那需要把 map 一起分发才有意义，而分发 map 会把源码交给用户，是另一个决定。
       */
      sourcemap: "hidden",
      // 两个页面入口：主界面与安装器。安装器是独立 html，不进首屏预算
      rollupOptions: {
        input: {
          index: resolve(__dirname, "src/renderer/index.html"),
          installer: resolve(__dirname, "src/renderer/installer.html"),
        },
      },
    },
  },
});
