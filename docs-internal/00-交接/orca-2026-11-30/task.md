# Task: 待办 #9 — B1 技能系统第 2 段（前端设置页、`/` 呼出、UI Stage B 与收尾修复）

> **重要前置**：
> 1. 完整阅读 `D:/项目/HiBot/.orca/context.md`（§1.5–§3 B1 接口与预算契约）和 `D:/项目/HiBot/.orca/ui-audit.md`（Stage B 视觉动效与头less安全红线）。
> 2. **直接在你当前「核心主程」群聊会话中执行，严禁再启动任何 child worker / 子工作区！**
> 3. **保留 `.orca/context.md`、`.orca/ui-audit.md` 与 `.orca/task.md`**；不要改 `package.json` 的 `0.1.0` 版本；不碰 `docs-internal/.local.zip`；不得污染 `C:\Users\28420\.hibot\`；**不要自行 `git commit` / `git push`**。

---

## 一、先修第 1 段（`f4201bf`）与 Stage A（`5471ffe`）查出的 7 处细节问题
1. **`parseSkillFrontmatter` 放宽普通标点（`packages/host/src/skills.ts`）**：
   - 修复当前对标量值含 `'`、`>`、`!`、`|`、`&`、`*`、`{`、`}` 一律判 `bad_frontmatter` 的过度严格校验（例如 `description: Let's build it`、`a > b` 会在前端设置页变成误报源）；改为仅拒绝真正不支持的 YAML 引号/多行块/锚点语法结构，保留原有非法 frontmatter 单测并补充包含 `'` 和 `>` 的正常技能描述单测。
2. **后端小项清理与契约对齐**：
   - `DELETE /v1/skills/:id/enable`：确认保留“幂等 204”语义并在前端客户端与文档注释对齐预期；
   - `scanSkills()`：为同回合/短窗口内重复调用增加轻量请求级/短 TTL 缓存（或按轮次传递），避免单条群聊消息同步扫盘 2–3 次；
   - 删除 `packages/host/src/skills.ts` 中的死代码 `skillDirectoryName()`；
   - 为 `packages/store/migrations/0029_agent_skills.sql` 和 `0030_turn_journal_skill.sql` 补全清晰的 why-comment（符合仓库迁移注释约定；确保现有 store 测试与迁移幂等全过）。
3. **修复 `Ctrl+Shift+P` 冷启动失效 Bug（`apps/desktop/src/renderer/src/App.tsx` + `e2e/keymap-custom.spec.ts`）**：
   - `eb454da` 懒加载 `CommandPaletteHost` 后，`"toggle-theme"` 仅在打开过一次 `Ctrl+K` 后才响应。请在 `App.tsx` 的 `APP_KEY_COMMANDS` 与 `keyActionsRef` 中补全 `"toggle-theme": () => toggleTheme()`（与面板切换保持同一状态源），并更新 `e2e/keymap-custom.spec.ts` 移除“先按一次 `Ctrl+K`”的前置绕行，真正验证冷启动后直接按 `Ctrl+Shift+P` 即可切换主题并跨窗口同步！
4. **Settings 清理**：
   - 对 `settings-panel.tsx` 拆栏后的 JSX 缩进进行规范格式化；将仍叫 `.settings__panel--providers` 的外壳类名语义化重命名为 `.preferences__panel`（同步更新所有 CSS 与 E2E 引用）。

---

## 二、B1 技能系统第 2 段桌面端前端（严守 ≤ 120KB 首屏 JS 预算）

> 核心红线：`features/skills/` 必须**完全随 `SettingsPanel` / `SkillPalette` 懒加载**，不得静态打入首屏 `index-*.js`；渲染层引用 `@hibot/protocol` 仅限 `import type`，严禁引入 Zod 或节点包进首屏！

1. **Settings → 「技能」分区（`data-testid="settings-nav-skills"`）**：
   - 接入两栏偏好设置左侧导航（按 `ui-audit.md` 与现行 `settings-nav-*` 规范）；
   - 展示已扫描技能列表：
     - 正常技能（名称、来源/作用域、描述、声明工具清单；按 Bot 启用/停用开关，真实调用 host CRUD 接口）；
     - **`missingFile` 缺文件态**（保留可见与授权管理但清晰灰置标注，支持停用或删除）；
     - **解析错误态**（清晰显示错误徽标与具体报错原因，提示用户修正）；
   - 支持**目录导入**（`<input type="file" webkitdirectory ...>` 读取目录内容提交到 `POST /v1/skills/import`）、**重新扫描**（`rescan`）、**磁盘删除**（带二次确认与 `.btn--danger-solid` 危险确认按钮）；
   - 保持窄屏（`<900px`）横向标签切换下无水平溢出。
2. **输入区 `/` 技能候选面板（`SkillPalette` 懒加载组件）**：
   - 仅在主入口 `App.tsx` 保留极轻量触发检测（如 `slashQueryAt`：仅在光标前位于行首或空白之后输入 `/` 时触发，参考 `mentionQueryAt` 逻辑，入口体积严格控制在 ~1KB 级别）；
   - 重 UI 候选面板按需 `lazy()` 加载，并与 `@` 提及面板**共用统一 `.composer-popover` 浮层容器**；
   - 支持键盘上下选择、`Enter`/`Tab` 选中、`Esc` 关闭与鼠标点击；选中后按 B1 后端 `POST /v1/threads/:id/messages` / `/skill-id` 契约准确传递并触发技能回合（兼容单 Bot 与群聊场景）。
3. **新增端到端闭环测试 `apps/desktop/e2e/skills.spec.ts`**：
   - 必须使用独立临时 `HIBOT_HOME`；覆盖：打开设置「技能」tab、列表正常/`missingFile`/error 渲染、按 Bot 切换启停、导入目录与重新扫描、确认删除、聊天输入框 `/` 弹出 `SkillPalette` 选择发送并验证后端真实命中技能回合。

---

## 三、UI Stage B 入口级质感与微动效收尾（对照 `.orca/ui-audit.md`）
1. **统一 `.composer-popover`**：同时美化 `@` 提及与 `/` 技能面板的浮层边框、毛玻璃、选中高亮与 `@starting-style` 弹出动画（严守无头首帧稳态可见，不设静态 `opacity: 0`）。
2. **流式输出内联光标 `.caret`**：助手消息正在流式生成正文末尾显示柔和闪烁光标，生成结束后自动消失，支持 `prefers-reduced-motion` 且对无头测试安全。
3. **工具调用卡片 `.tool__icon` 状态着色**：按 running / ok / error 状态赋予语义图标底色/前景色，提升工具流可读性。
4. **侧栏 Bot 实时状态点**：在侧栏列表为正在输出/待审批/出错等状态展示精致小状态点（同样遵循无头零首帧透明陷阱规则）。
5. **懒加载代码高亮**：仅在消息出现代码块时通过动态 `import()` 按需加载轻量高亮引擎（或在既有渲染路径安全分片），**严禁增加首屏 `index-*.js` / `jsx-runtime-*.js` 体积或带入 `ZOD_MARKERS`**；同步校验浅/深色下代码块对比度清晰可读。
6. **首屏预算更新**：在 `e2e/bundle-budget.spec.ts` 中调整 Stage A 临时锁死注释（`106.5KB` 阶梯已晋升为 Stage B 最终门禁 **`<= 120.0KB` gzip**，实测尽量控制在 **`<= 115.0KB`** 以保留安全缓冲），且逐个首屏 chunk 继续断言 0 `ZOD_MARKERS`。

---

## 四、全量验收要求
完成后请在 `D:/项目/HiBot` 依次执行并如实汇报全部结果：
1. `corepack pnpm -r build`
2. `corepack pnpm -r typecheck`
3. `corepack pnpm lint`
4. `corepack pnpm -r test`（确认修复 `parseSkillFrontmatter` 与迁移注释后 `@hibot/host` / `@hibot/store` / 全部包 0 失败）
5. `corepack pnpm exec playwright test e2e/skills.spec.ts e2e/keymap-custom.spec.ts e2e/bundle-budget.spec.ts e2e/smoke.spec.ts e2e/titlebar.spec.ts e2e/theme.spec.ts e2e/permission-settings.spec.ts e2e/shot-narrow.spec.ts e2e/shot.spec.ts --workers=1`（再视情况确认全套 E2E 无回归，汇报精确 pass/skip/fail 计数及 `bundle-budget` 逐文件大小）
6. 核对 `git status --short`、`package.json` `0.1.0`、`C:\Users\28420\.hibot\` 干净无污染。

> 回复规范：写进临时 `.md` 文件后用 `orca orchestration reply --body-file <path>` 回传，之后删掉临时文件；**不要自己执行 `git commit` 或 `git push`**。
