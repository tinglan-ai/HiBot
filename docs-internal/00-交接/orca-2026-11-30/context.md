# 侦察备忘：D1 首屏预算 + B1 技能系统

> 2026-11-28 第二轮。**只读侦察，未改任何源码**；基线 `c7cf691`。
> 数字均为本机实测（`apps/desktop/out/renderer` 构建于 09:29，无更新的源码）。

---

# 一、D1 首屏 bundle 预算：现状与瘦身切入点

## 1.1 口径（`e2e/bundle-budget.spec.ts`）

| 位置 | 内容 |
| --- | --- |
| `:22-30` | `const BUDGET_KB = 120`（注释写明「别再往上调」；历史 258.6 → 215.9 → 105.9） |
| `:32-46` | `firstScreenScripts(html)`：抓 `index.html` 里 `<script src>` + `<link rel="modulepreload">` 的 `.js`，**别的都不数**（CSS/内联 style 不在预算内） |
| `:35` | `ZOD_MARKERS`（`ZodError`/`$ZodType`/`invalid_type`…）在首屏每个 chunk 里都不得出现 |
| `:62-68` | 逐文件打印 `raw` / `gzip`（`gzipSync(body, { level: 9 })`） |
| `:71-75` | 合计 gzip ≤ 120KB 才通过 |
| `:77-81` | 逐个 first-screen chunk 断言 zod 特征串不存在 |

运行：

```bash
cd apps/desktop && corepack pnpm exec electron-vite build
cd ../.. && corepack pnpm exec playwright test e2e/bundle-budget.spec.ts -g "首屏体积" --workers=1
```

## 1.2 实测（2026-11-28 09:3x，本机）

```
./assets/index-BklmqBXA.js        raw 168.6KB  gzip 53.6KB
./assets/jsx-runtime-Db-_YT-E.js raw 213.6KB  gzip 65.8KB
首屏合计 raw 382.2KB  gzip 119.4KB（预算 120KB）         ← 只剩 0.6KB 余量
```

> **口径修正**：交接文档/上一轮说的「117.8KB」已过期，当前是 **119.4KB（99.5%）**。
> 也就是说：**B1 只要往首屏加东西，这条门禁立刻红**（见 §1.5）。

`out/renderer/assets/` 全部 11 个 chunk（raw / gzip，KB）：

| chunk | raw | gzip | 是否首屏 |
| --- | --- | --- | --- |
| jsx-runtime-Db-_YT-E.js（= react-dom + react + scheduler） | 213.6 | 65.8 | ✅ modulepreload |
| index-BklmqBXA.js（App 与所有 eager 依赖） | 168.6 | 53.6 | ✅ script |
| settings-panel-OMGOc_Wk.js | 60.2 | 16.2 | 懒加载 |
| bot-form-modal-B7pViIt9.js | 28.6 | 9.2 | 懒加载 |
| tasks-panel-DbET9cth.js | 15.1 | 5.4 | 懒加载 |
| sessions-panel-CJMlPwvf.js | 14.9 | 5.0 | 懒加载 |
| approvals-panel-O3G0UNGk.js | 13.1 | 4.4 | 懒加载 |
| keymap-overlay-CcmNAuld.js | 7.7 | 2.9 | 懒加载 |
| installer-Ddfv8yn3.js | 8.7 | 2.8 | 安装器页（不进首屏预算） |
| group-create-modal-GcWPTr9H.js | 3.3 | 1.6 | 懒加载 |
| archived-panel-BH2yyubk.js | 2.3 | 1.1 | 懒加载 |

合计 JS 536.2 raw / 168.0 gzip。**懒加载这套已经做对了**（`components/lazy-panels.ts`）：
设置/审批/任务/会话/Bot 表单都不在首屏。剩下的增量只能来自 entry 自己。

## 1.3 index 包内归属（sourcemap 采样归因，generated KB）

用 `out/renderer/assets/index-*.js.map`（`sourcemap: "hidden"` 产物）按 `node:module` 的 `SourceMap` 每 64B 采样归因：

| 生成字节 | 模块 | 说明 |
| --- | --- | --- |
| 35.8KB | `src/renderer/src/App.tsx`（3453 行） | 根组件；内联了 composer/侧栏/命令处理 |
| 10.6KB | `features/onboarding/onboarding-wizard.tsx` | 首跑向导 |
| 9.6KB | `lib/client.ts` | HTTP 客户端（首屏就要） |
| **7.6KB** | `features/memory/memory-panel.tsx` | **只在打开记忆面板时要** |
| 6.1KB | `features/chat/components/message-row.tsx` | 消息流 |
| 5.5KB | `state/chat.ts` | 首屏就要 |
| 5.4KB | `lib/keymap.ts` | 快捷键 |
| 5.2KB | `features/bots/avatar/presets.tsx` | 头像预设（侧栏即用） |
| 4.3KB | `lib/markdown.ts` + 2.0KB `components/markdown.tsx` | 消息渲染 |
| 4.3KB | `hooks/use-virtual-list.ts` | 消息流 |
| 4.2KB | `features/settings/components/model-name-field.tsx` | **只被 settings / bot-form / onboarding 用** |
| 3.8KB | `packages/protocol/dist/pure.js` | 首屏要用 |
| 3.8KB | `features/chat/components/run-revert.tsx` | 消息行里的撤销 |
| 3.4KB | `features/approvals/components/approval-card.tsx` | 审批条 |
| **3.1KB** | `features/command/command-palette.tsx`（+1.3KB host） | **只在 Ctrl+K 时要** |
| 3.0KB | `components/ui/icons.tsx` | 首屏要用 |

`jsx-runtime` 包 213.6KB 里：react-dom-client.production 198.1KB + react 7.6 + react-dom 3.5 + scheduler 3.4。
**React 运行时 = 65.8KB gzip = 预算的 55%**；不换框架就砍不动（Preact 兼容层能省一半，但这是另一个决定，不在 D1）。

## 1.4 建议的瘦身切入点（按「安全/改动量」排序）

估算方法：生成字节 ÷ 3.15（index 包实测压缩比 168.6/53.6）。改完必须重跑 §1.1 的命令取真数。

### 第一档：纯懒加载，无视觉变化（≈ 8.5KB gzip）

| # | 改什么 | 依据 | 估算 |
| --- | --- | --- | --- |
| 1 | `OnboardingWizard` 改懒加载（含被它拖进来的 `ModelNameField`） | 静态 import 在 `App.tsx:69`，渲染已条件化 `App.tsx:3357`（`onboardingOpen ? …`）。改成 `React.lazy` + 现有 `PanelBoundary`/Suspense 即可；顺手把 `model-name-field.tsx` 从 entry 带走 | 10.6 + 4.2 = **14.8KB gen ≈ 4.7KB gzip** |
| 2 | `MemoryPanel` 改懒加载 | import 在 `App.tsx:51`，渲染本来就有条件 `App.tsx:3401`（`memoryAgentId === null ? null : …`），外面已包 `PanelBoundary` —— **改动最小的一处** | **7.6KB gen ≈ 2.4KB gzip** |
| 3 | `CommandPaletteHost` 改懒加载 + Ctrl+K 预取 | import `App.tsx:68`，常驻渲染 `App.tsx:3384`。照 `lazy-panels.ts` 的 `PANEL_PRELOAD` 模式（`:97`）：首次 Ctrl+K 前不加载 | 4.4KB gen ≈ **1.4KB gzip** |

小计：**≈ 26.8KB gen ≈ 8.5KB gzip → 110.9/120（余量回到 ~9KB）**。

### 第二档：把「消息流」整体切成懒 chunk（再做 ≈ 8.6KB gzip，合计 ≈ 17KB）

| 改什么 | 依据 |
| --- | --- |
| 抽一个 `<ChatStream>`：`MessageRow`(6.1) + `tool-card`(2.4) + `run-revert`(3.8) + `approval-card`(3.4) + `markdown.tsx`(2.0) + `markdown.ts`(4.3) + `error-bar`(0.9) + `use-virtual-list`(4.3) ≈ **27.2KB gen ≈ 8.6KB gzip** | import 在 `App.tsx:77-84`；使用点 `App.tsx:2964`（MessageRow）、`:3033`（ApprovalCard） |

风险：首帧消息区要靠现有骨架/`DelayedSkeleton`（`components/feedback.tsx`）顶一下；
会话历史在本地磁盘读取只要 10–18ms（`lazy-panels.ts:26-40` 的取证），可接受，但要先跑
`e2e/lcp.spec.ts` / `perf.spec.ts` / `skeleton-theme.spec.ts` 看有没有回归。

### 不收的（记录在案，别再试）

- **React/react-dom**：65.8KB gzip，首屏绝对大头；只有换 Preact（或降到 `preact/compat`）才能动，属于产品级决定。
- **`App.tsx` 本身 35.8KB**：根组件，只能靠「把内部大块抽成懒子组件」间接减，抽的时候要保住
  `mention`/`keymap`/命令处理这些首屏交互（`App.tsx:678-700`、`:1198-1201`）。
- **`lib/keymap.ts` 5.4KB**：全局快捷键要早注册，延后加载会让「刚启动那 100ms 按键无效」，不值。

## 1.5 与 B1 的硬耦合（排期必须先 D1 后 B1）

B1 的「输入 `/` 弹技能候选」必然要改 `App.tsx` 的 composer（`App.tsx:3089-3134` 的联想列表 / textarea），
**这部分代码会进 index 首屏 chunk**。当前余量 **0.6KB**，哪怕只加一个候选列表组件也会超预算。
→ **B1 的界面工作开始前，D1 第一档（≈8.5KB）必须先落地**；否则 `bundle-budget` 必红。

---

# 二、B1 技能系统：设计与源码入口

## 2.1 设计真相源（先读这三份，冲突已标出）

| 文档 | 位置 | 关键内容 |
| --- | --- | --- |
| **下一轮实施计划 §B1** | `docs-internal/40-规划/03-下一轮实施计划.md:240-320` | 三条核心决策、SKILL.md 格式、注入方式、改动清单、验收、风险 |
| 扩展机制 | `docs-internal/10-架构/07-扩展机制.md:17-60` | 目录结构、frontmatter 示例、发现/常驻/调用/隔离、技能包分发与公司版优先级 |
| 交接 | `docs-internal/00-产品/09-交接与继续开发.md:135-136` | 「技能是提示词不是插件、格式与 TabTin 的 SKILL.md 取并集、正文按用户消息注入」 |
| PRD | `docs-internal/00-产品/02-产品需求文档-PRD.md:168`（US-028）、`:394`（Epic 14） | `/` 呼出、可带参数、按 Bot 授权、能启用/停用 |

### 三条决策（实现时不能违背）

1. **技能 = 提示词，不是插件**：不引入第二套执行通道；要做事走 `run_command` 等既有工具与权限。
2. **真相在文件系统**：`<HIBOT_HOME>/skills/<skill-id>/SKILL.md`；库里只存「哪个 Bot 启用了哪个技能」。
3. **授权只收紧**：投喂工具 = 技能声明 ∩ 当前档位 ∩ 策略允许（技能不能把只读 Bot 变成能跑命令）。

### 文档之间的 4 处冲突（动代码前先定，否则会写歪）

| # | 冲突 | 建议 |
| --- | --- | --- |
| 1 | 工具名：计划写 `read_skill`（`:308`），架构文档写 `load_skill`（`07-扩展机制.md:47`） | 用 **`read_skill`**（与计划/改动清单一致），顺手改架构文档 |
| 2 | 迁移号：计划写 `0028_agent_skills.sql`，但 **`0028_run_id.sql` 已存在** | 新文件用 **`0029_agent_skills.sql`**（`migrate.ts:19` 的 `^(\d{4})_[a-z0-9_]+\.sql$`，按号升序执行） |
| 3 | frontmatter 字段集：计划只认 4 个（`name/description/tools/tags`），架构文档另有 `title/version/author/requires` | 按计划取 **并集的必要子集**：`name`(必填) + `description` + `tools` + `tags`；其余**忽略并写注释**（不引 yaml 依赖，手写解析） |
| 4 | TabTin 的 `auto_activate_for` | HiBot 没有 App 概念 → **明确忽略并写进代码注释**（计划 `:285-287` 点名要求） |

## 2.2 现状：`skill` 在全仓源码里 **0 命中**

```
grep -rni "skill" packages/*/src apps/desktop/src e2e scripts  → 0
```
即：没有半成品、没有占位文件、没有旧协议。B1 是纯新增。

## 2.3 代码锚点（按数据流，从磁盘到界面）

### ① 目录与解析（新建 `packages/host/src/skills.ts`）

- `HIBOT_HOME` 口径现成两处，必须保持一致：`packages/host/src/app.ts:54-57`（`dataDir`）、
  `packages/host/src/startup-log.ts:57-58`（`defaultLogDir()`：`HIBOT_HOME ?? ~/.hibot`）。
- 建议对外签名（纯函数优先，先单测再接 turn）：
  ```ts
  parseSkillFrontmatter(raw: string): { meta: SkillMeta; body: string }   // 手写，不引 yaml
  composeSkillInvocation(body: string, args: string): string             // 正文 + 用户参数 → 一条 user 消息
  skillCatalogLines(skills: readonly SkillSummary[]): string             // 系统提示里的 name + description
  scanSkills(homeDir: string): SkillRecord[]                             // <HIBOT_HOME>/skills/*/SKILL.md
  ```
- 正文上限 8KB（计划 `:311` 的验收项：超限拒绝并说明）。`references/` 不进上下文，靠 `read_skill` 另行按需读。
- 解析若渲染器也要用（列表要显示 name/description），把纯函数放到
  `@hibot/protocol/pure` 子路径（先例：`features/settings/sections/rules-section.tsx:3` 为了不把 zod 拉进首屏，
  从 `@hibot/protocol/pure` 引 `describeCron/nextRunAfter`）。

### ② 系统提示注入（`packages/host/src/app.ts`）

- `:646 systemPromptFor(agent)` → `:700 composeSystemPrompt(agent, base)`。
- 记忆的先例就在 `:647`：`memoryService?.forPrompt(agent.id, MEMORY_PROMPT_BUDGET)`。
  **技能清单也必须挂在 `systemPromptFor` 里**（不是某个调用点）：`:640-651` 的注释写明了原因——
  首跑、续跑、群聊补跑、断点续跑四条路都走它（`:1108-1114`、`recovery.ts:130`、`recovery.ts:773`），
  在别处拼一次就一定有一条路漏掉。
- 内容：已启用技能的 `name + description`（每条 ~40 字）+ 一句「正文用 `read_skill` 读」。

### ③ 工具投喂与权限交集（最敏感的一段）

调用链（已核对）：

```
turn.ts:1173 toolsFor(deps, state)
  → registry.ts:31 selectToolsFor(input)                 // 绑定 ALL_TOOLS
    → select.ts:86 selectTools(input, all)
       :105-108  tier 过滤（minTier > tier 直接不投喂）
       :~99-104  按意图分组 + ALWAYS_ON(:14 read_file/list_dir/search_files/request_tools)
  → turn.ts:1187-1191 公司策略过滤（disabledTools 根本不出现）
  → turn.ts:882 toOpenAiTools(toolsFor(...))             // 发给模型
```

- 技能的交集**加在这里**：技能声明 `tools: [...]` 只能**再收窄**上面这一轮的结果
  （`activeSkill.tools ∩ selected.map(name)`），绝不能反向补进 `selectTools` 没给的工具。
- **顺序必须保持 `ALL_TOOLS` 的原有顺序**：`select.ts:78-80` 的注释说明模型侧 prompt 缓存按工具表前缀命中，
  重排会让整段缓存失效。
- 需要的依赖注入：`RunTurnDeps`（`turn.ts:114-176`）现在已有 `memory?: (agentId) => MemoryHandle | null`、
  `policy?: () => AgentPolicy`；照这个形状加 `activeSkill?: () => SkillActivation | null`（每轮现读，理由同 policy `:640`）。
- 工具定义模板：`packages/tools/src/builtin-search.ts:44-58`（`name/description/inputSchema/capabilities/groups/minTier/timeoutMs/outputBudgetChars/execute`）。
  `read_skill` 建议：`groups: ["meta"]`、`minTier: "readonly"`、`capabilities: ["fs.read"]`、
  输出受 8KB 正文上限约束。**新增工具必须登记到 `packages/tools/src/all-tools.ts:26`**（否则模型看不见、权限也判不到）。
- 工具运行时上下文：`turn.ts:1580-1600` 构造 `ToolContext`（定义 `packages/tools/src/types.ts:210-240`），
  记忆句柄的注入点在 `:1577` + `:1593`（`...(memoryHandle === null ? {} : { memory: memoryHandle })`）——
  `skills` 句柄照抄这一行即可。

### ④ `/技能名 参数` 的用户消息注入（权威位置在宿主）

- HTTP：`app.ts:2219 POST /v1/sessions/:id/messages` → `app.ts:2300 appendUserMessage(...)`
  （函数定义 `turn.ts:381`，签名含 `{ sessions, messages, bus }` + `{ sessionId, text, clientMessageId }`）。
- 计划要求「正文 + 用户的参数」合成**一条 user 消息**（`:288-294`，TabTin 经验：user 侧内容才被当成"要照做的事"）。
  展开**必须在宿主、在 append 之前**：界面只发原始 `/周报 数据在 reports/`，否则换客户端/深链/群聊就丢语义。
- 群聊注意：`app.ts:2300` 的注释说明用户消息只落一次（多 Bot 共用），技能展开也同理，别按 responder 展开多次。
- 自动匹配（模型自己判断）只给「清单 + `read_skill`」，**不全量注入正文**（计划 `:295-297`）。

### ⑤ HTTP 契约（新建 `packages/host/src/routes/skills.ts`）

模板：`packages/host/src/routes/rules.ts:1-50` —— Hono 路由 + `@hibot/protocol` 的 zod 契约 + `toX(row)` 用
`satisfies`（类型对不上编译就红，不等运行时）。挂载点：`app.ts:2365 mountRules(app, {...})` 旁边；
前缀常量 `API_PREFIX = "/v1"`（`packages/protocol/src/version.ts:5`）。

端点（计划 `:312`）：`GET /v1/skills`、`GET /v1/skills/:id`、`POST /v1/skills/:id/enable`、`DELETE`。
鉴权/中间件与其它 `/v1/*` 一致（`app.ts:765-781` 那段统一中间件）。

### ⑥ 协议与存储

- 新协议文件 `packages/protocol/src/skills.ts`（`SkillSummary` / `SkillDetail` / `InstallSkillInput`），
  并在 `packages/protocol/src/index.ts` 末尾照现有风格 `export * from "./skills.js";`。
- 迁移 `packages/store/migrations/0029_agent_skills.sql`：
  `agent_skills(agent_id, skill_id, enabled_at)`（计划 `:311`）。迁移由 `migrate.ts:19-36` 自动发现、
  按 4 位号升序执行——**不需要改任何注册表**。注意 `scripts/verify-package.mjs` 的
  `MIN_MIGRATIONS = 19` 是**下限**，多一个不会红。
- 仓库层 `packages/store/src/agent-skills.ts`，照 `rules.ts` 的形状；在 `packages/store/src/index.ts` 导出。
- 文件被外部删掉的语义（计划验收）：列表标「文件不在了」，**启用关系保留**——
  即 `agent_skills` 行不因扫不到文件而删。

### ⑦ 桌面端界面

| 位置 | 现状 | B1 要做的 |
| --- | --- | --- |
| 设置页 | `features/settings/components/settings-panel.tsx`：import `:30-37`，渲染 `:543-566`（Permission → Policy → System → Rules → Notify → Usage → Update） | 新增 `features/skills/`（新目录）一节，插在「定时规则」附近；**设置面板已是懒 chunk（16.2KB gzip），不占首屏** |
| 区段写法 | `sections/rules-section.tsx:1-40`（`origin/token` 直连 HTTP）或 `permission-section.tsx`（走 `client`） | 与 `rules-section` 同款：列表/启用/看正文/删除/从文件夹导入 |
| 输入框 `/` | `App.tsx:678-700` 的 mention 机制：`mentionQueryAt`（`lib/mentions.ts:36`）、`mentionMatches`（`App.tsx:680-686`）、列表渲染 `App.tsx:3091-3130`、textarea `:3134`、键盘处理 `:1198-1201` | 平行加一条纯函数 `slashQueryAt(text, caret)`（**别塞进 mentions.ts**，两者语义不同）+ 候选列表；**这段代码进首屏 chunk → 先做 D1**（§1.5） |

服务端解析的类似物：`packages/host/src/mentions.ts:51 parseMentions`（纯文本 → 对象，配 `mentions.spec.ts`）。
`/技能` 的解析也应是同一个形状的纯函数。

## 2.4 现有测试写法与门禁

| 层 | 现有样例（照抄结构） |
| --- | --- |
| 纯函数/协议 | `packages/protocol/src/*.spec.ts`？没有——协议测试在消费侧；纯函数测试见 `packages/host/test/cron.spec.ts`、`mentions.spec.ts` |
| 宿主集成 | `packages/host/test/app.spec.ts`、`helpers.ts`（建库/起宿主/发消息的共用件）、`group.spec.ts`、`turn` 相关：`retry.spec.ts`、`crash-safety.spec.ts` |
| 桌面单测 | 与源码同目录的 `*.spec.ts`（`features/settings/sections/rules-section.spec.ts`、`permission-section.spec.ts`），`renderToStaticMarkup` 跑 SSR 断言 |
| E2E | `e2e/command.spec.ts`（Ctrl+K 面板）、`e2e/bot-settings.spec.ts`、`e2e/approvals*.spec.ts`、`e2e/bundle-budget.spec.ts`（首屏门禁） |
| 门禁 | `corepack pnpm lint`（oxlint `--deny-warnings`）、`-r typecheck`、`-r test`、`scripts/verify-package.mjs`（出产物后跑） |

**门禁缺口（与 B1 有关，先记下别当成已有）**：

- `scripts/check-as.mjs` **不存在**——它是计划里的 D2（`40-规划/03:428`，触发条件见
  `30-工程/02-工程结构与开发规范.md:206`：「出现第 2 个写代码的人，或 `as` 超过 10 处」）。
- 文档 `30-工程/04-构建打包与发布.md:184-185` 提到的 `scripts/verify-bundle.mjs`、
  `scripts/check-native.mjs` **也不存在**（`git ls-files scripts/` 只有 `pack-setup.mjs` / `release.mjs` /
  `verify-package.mjs` + fixtures/vendor）。按「引用了不存在的脚本」处理，别在 B1 的计划里当成可跑的步骤。

## 2.5 实施顺序（把风险压到最低）

1. `packages/host/src/skills.ts` 的解析 + `composeSkillInvocation` + `skillCatalogLines`（纯函数，先单测，
   计划 `:319` 明确要求「先把技能正文怎么进上下文写成一条独立函数并单测，再动 turn.ts」）。
2. 协议 + 迁移 0029 + store 仓库（不动 turn.ts）。
3. `routes/skills.ts` + 挂载（端点可先只有 GET）。
4. `app.ts composeSystemPrompt` 追加技能清单（只读，不加工具）。
5. `tools/builtin-skill.ts` 的 `read_skill` + `all-tools.ts` 登记 + `ToolContext.skills`；
   `turn.ts toolsFor` 做交集（**先写「声明 ∩ 档位 ∩ 策略」的纯函数并单测**，再接线）。
6. `/技能名` 在 `app.ts:2219` 的 send 路由里展开。
7. 界面：设置区（懒 chunk，随时可做）+ composer `/` 候选（**D1 第一档落地之后**）。

**风险点**：第 4/5/6 步都落在全仓最敏感的三处（`composeSystemPrompt`、`toolsFor`、`appendUserMessage`），
每一步都要有「老行为不变」的回归断言（`app.spec.ts` / `retry.spec.ts` 已有同类断言可抄）。

---

# 三、B1 精确行为与接口细则（

> 本节是「B1 后端核心 / B1 前端与 E2E 闭环」两步的实施契约。
> 标 **[文档未定]** 的条目是原文档没写死、由本节裁决的地方——动手前先按本节，别再各自发挥。
> 行号基线：`eb454da`（D1 瘦身后）。

## 3.1 技能目录、ID 与文件边界

```
<HIBOT_HOME>/skills/
  <skill-id>/
    SKILL.md          # 必需，只认这一个文件名（大小写敏感）
    references/       # 可选，只能按需读，绝不自动进上下文
    scripts/          # 可选，B1 不执行；有它也不代表能跑
```

- `HIBOT_HOME` 口径与宿主一致：`app.ts:54-57` / `startup-log.ts:57-58`（`HIBOT_HOME ?? ~/.hibot`）。
- **ID 来源与校验 [文档未定] 裁决：目录名就是 id**，frontmatter 里的 `name` 只用于**一致性校验**：
  - 正则：`^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$|^[a-z0-9]$`（小写字母/数字/连字符，1–64 字符，首尾不能是连字符）。
  - 拒绝：`.` / `..`、含 `/` `\` `:`、Windows 保留名（`con/prn/aux/nul/com1-9/lpt1-9`）、含空格或大写。
  - 扫描只认 `skills/` 的**直接子目录**（不递归找嵌套 SKILL.md）；`SKILL.md` 必须是普通文件（拒绝符号链接），
    `realpath(skillDir)` 必须在 `realpath(skillsRoot)` 之下——两道（名字正则 + realpath 前缀）是防路径穿越的唯一可靠做法。
- **`references/` 读取边界**：相对路径必须匹配 `^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$`，逐段拒绝 `.` 与 `..`，
  且 `resolve(target).startsWith(resolve(skillDir) + sep)`；只允许普通文件（拒符号链接/目录）。
- **8KB 规则 [文档未定] 裁决：拒绝，不截断**。按 **UTF-8 字节数**（`Buffer.byteLength(body, "utf8")`）计，`> 8192` 即
  `invalidReason = "body_too_large"`：列表里照常出现（可诊断）、标「正文 9.2KB / 上限 8KB」、**不参与启用后的注入、导入时 400**。
  静默截断会让模型按半个流程做事，比明确报错更危险。
- 文件名不合法/缺 SKILL.md 的目录：列表里标 `invalidReason = "missing_skill_md"`（不删用户的目录）。

## 3.2 `SKILL.md` 格式与解析边界（与 TabTin 兼容）

- 只认**文件开头**的 `---` 块：第 1 行必须是 `---`（允许 UTF-8 BOM），到下一行**恰好是 `---`** 结束；
  块外全部是正文。没有 frontmatter → `invalidReason = "missing_frontmatter"`（不猜）。
- 支持的 YAML-lite 子集（手写解析，不引 yaml 依赖）：
  - `key: value`（单行，去首尾空白）；
  - `>` 折叠多行与 `|` 字面多行（缩进续行拼成一段，`>` 以空格连接、`|` 以换行连接）；
  - 列表两种写法：行内 `[a, b]`（逗号可带空格）与块列表（`  - a`，每行一项）；
  - 其余语法（嵌套 map、锚点、引号转义）**不支持**：解析失败 → `invalidReason = "bad_frontmatter"`，不猜。
- 只认四个键：`name` / `description` / `tools` / `tags`（计划 `:255-280`）。多出的键**忽略但记录**在 `ignoredKeys` 里
  并写注释：TabTin 的 `auto_activate_for` 是**有意**忽略（HiBot 没有 App 上下文），不是漏了。
- 容错裁决：缺 `name` → 用目录名当 id 显示，但 `invalidReason = "missing_name"`（不可启用）；
  `name !== 目录名` → `invalidReason = "name_mismatch"`（防止两套 id 语义）；`tools` 里不认识的工具名 → 不致命，
  保留能认识的、把不认识的放进 `unknownTools` 让界面提示（**不要静默丢**，也不要整条技能作废）。
- 正文边界：关闭 `---` 之后的全部内容；`trimEnd()` 后为空 → `invalidReason = "empty_body"`。
- 大小上限只卡 `SKILL.md` 的正文；`references/` 单个文件上限建议 256KB、单次 `read_skill` 输出仍走
  `truncateOutput`（`tools/src/truncate.ts:7`，头 70%/尾 30%）与工具自己的 `outputBudgetChars`。

## 3.3 HTTP 端点与契约（歧义已裁决）

> 文档原文（计划 `:312`）只写了 `GET /v1/skills`、`GET /v1/skills/:id`、`POST /v1/skills/:id/enable`、`DELETE`，
> **没有区分「停用启用关系」与「删除磁盘技能」**。本文件裁决为**两件事、两个端点**，这也是验收项
> 「技能文件被外部删掉 → 启用关系保留」能成立的前提。

| 方法/路径 | 语义 | 请求/响应 | 错误 |
| --- | --- | --- | --- |
| `GET /v1/skills?agentId=` | 扫盘列表；带 `agentId` 时每项附 `enabled` | `{skills: SkillSummary[]}` | — |
| `GET /v1/skills/:id` | 详情：正文、`references` 清单、`ignoredKeys`、绝对路径、字节数 | `SkillDetail` | 404 `NOT_FOUND` |
| `POST /v1/skills/:id/enable` | **只改「Bot 启用关系」**；body `{agentId, enabled:boolean}` | 200 `{enabled}` | 404（agent 不在）；skill 文件不在也**允许**（关系保留） |
| `DELETE /v1/skills/:id/enable?agentId=` | **停用**（只删 `agent_skills` 一行） | 204 | 404 |
| `DELETE /v1/skills/:id` | **删磁盘技能**（`rm -rf` 该目录）+ 级联清掉所有 `agent_skills` 行（否则留下指向不存在 id 的孤儿关系） | 204 | 404；**拒绝**删 `realpath` 不在 `skillsRoot` 下的目录 |
| `POST /v1/skills/import` | 导入（见下） | 201 `SkillSummary` | 400 `VALIDATION_FAILED` / 409 `CONFLICT`（id 已存在） |

- 契约写法照 `routes/rules.ts`：`safeParse` + `makeProblem("VALIDATION_FAILED"| "NOT_FOUND"| "CONFLICT", {detail, context})`，
  `firstIssue()` 取第一条 issue（`routes/rules.ts:65`）；204 用 `c.body(null, 204)`（`:159`）；201 用 `c.json(x, 201)`（`:118`）。
- 列表项必须能表达异常态：`{id, name, description, tags, tools, enabled, bodyBytes, valid, invalidReason?, ignoredKeys?, unknownTools?}`。
  验收「文件被删 → 列表标『文件不在了』，启用关系保留」= 列表要把 `agent_skills` 里有、扫盘没有的 id 也返回（`missingFile: true`）。
- **导入方式 [文档未定] 裁决：渲染器 `<input type="file" webkitdirectory>` + `POST /v1/skills/import`**，body
  `{files: [{path: "SKILL.md", content: "…"}, {path: "references/x.md", content: "…"}]}`（只收 `.md`，
  `path` 用 3.1 的相对路径规则，单文件 ≤ 256KB，总数 ≤ 50）。宿主先写临时目录再原子 rename 到 `skills/<id>/`。
  理由：preload 只暴露 origin/token/platform/saveTextFile，且注释写明「业务 RPC 一律走 HTTP/SSE，不在这里加口子」
  （`apps/desktop/src/preload/index.ts:1-8`）——导入选路径不该破这条。备选（原生 `dialog.showOpenDialog` + 新 IPC
  + `{sourceDir}` 端点）要多改 preload/主进程，B1 不做。

## 3.4 激活与工具收窄：生命周期与传递链

**作用域 [文档未定] 裁决：收窄只作用于「携带 `/技能名` 的那一轮 turn」**，不跨轮、不改会话状态。
- 理由：`toolsFor` 本来每轮重算（`turn.ts:1173`，每轮请求都调 `:882`），turn 作用域不需要新表；
  跨轮收窄会让用户下一句普通提问突然少一堆工具，而界面不会解释为什么。
- 技能正文已进历史（见 3.5），后续轮次模型仍按正文做事，只是工具回到正常集合。
- 需要跨轮时再单开一个决定（`sessions.active_skill_id`），B1 不做。

**传递链（单聊/群聊同一条）**：

```
POST /v1/sessions/:id/messages (app.ts:2219)
  → chooseResponders(session, responders, rawText)        // ① @ 点名必须用**原文**，不能用展开后的正文
  → resolveReplyPlans(...)                               // ② 先验网关，再落消息（现状 :2258）
  → appendUserMessage({text: rawText})                    // ③ 存原文（见 3.5）
  → runReplies({ userText: rawText, skillsForTurn: {id, tools}[] })
       └ runReply(plan) → runAssistantTurn(turnDeps(...), { userText: expandedText,
                                                          activeSkill: {id, tools} })
            └ turn.ts toolsFor → selectToolsFor(...) → 与 activeSkill.tools 取交集
```

- `AssistantTurnInput`（`turn.ts:65-110`）加 `activeSkill?: { id: string; tools: readonly string[] }`；
  `toolsFor`（`:1173-1191`）在**现有的 tier 过滤 + policy 过滤之后**再 `filter(tool => declared.includes(tool.name))`。
  绝不能反向补：技能声明里有、但 `selectToolsFor` 没给的工具，不许因为技能而出现。
- 交集必须保持 `ALL_TOOLS` 顺序（`select.ts:78-80`：prompt 缓存按工具表前缀命中）。
- **群聊**：`runReplies` 每个 responder 各自调一次 `runAssistantTurn`（`app.ts:1085-1120`），
  `authorAgentId`/`systemPromptFor(agent)` 都是按 Bot 取的 → **工具收窄与技能清单天然各自独立**。
  每个 Bot 的交集用它**自己的**启用关系算：`skills.listEnabled(agent.id).has(skillId)`，没启用则该 Bot 不注入正文也不收窄。
- 收窄只发生在**显式 `/` 调用**：模型自己 `read_skill` 只读文本，**不改当轮工具集**（否则模型一次试探性读技能就能悄悄剥夺自己的工具，
  行为不可解释）。`request_tools` 的解锁路径（`:1670`）不受技能影响。

**`/` 的识别规则 [文档未定] 裁决**：只在消息**第一个 token** 形如 `/<id>` 且该 id 命中合法技能时才算调用；
`/usr/bin`、`/etc/hosts` 这类照旧当普通文本发出去。判定放在 `chooseResponders` **之后**、落库之前。

## 3.5 正文怎么进上下文（避开 `message_parts.kind` 的 CHECK）

**硬约束（实测）**：`message_parts.kind` 是 SQLite CHECK `IN ('text','reasoning','tool_call','attachment')`
（`store/migrations/0001_init.sql:30-38`）—— 加一种 `skill` kind 要重建表，风险和迁移成本都不该在 B1 付。

**裁决 [文档未定]**：不动 part kind，改成两个**消息列**（`ALTER TABLE` 便宜且可空）：

- `text` part 仍存**用户原文** `/weekly-report 数据在 reports/`（界面气泡干净，PRD 的「看到用了哪个技能」靠徽标）；
- `messages.skill_id TEXT`（可空）= 这一条用了哪个技能；
- `messages.skill_body TEXT`（可空）= 展开时的正文快照（**快照，不是每次重读文件**：技能文件之后被改，历史不能跟着变）；
- `historyContent()`（`turn.ts:1699-1713`）在 `role === "user" && skill_body !== null` 时返回
  `skill_body + "\n\n" + text`；模型侧看到的就是计划要的「正文 + 参数」，而 `messages.listBySession` 一行都不用改。
  （它是模型历史的**唯一**格式化点，改一处四条路全覆盖。）
- `userText`（意图判断用，`AssistantTurnInput.userText`）传**展开后**的文本，让 `selectTools` 的意图正则看到技能正文里的词；
  真正的收窄由 3.4 的交集保证。
- 迁移 `0029_agent_skills.sql` 一并 `ALTER TABLE messages ADD COLUMN skill_id TEXT;` + `skill_body TEXT;`
  （写 `ALTER` 前先 `sqlite_master` 检查列是否已存在——本仓迁移是一次性顺序执行，但测试库会复用）。

## 3.6 `read_skill` 工具（模型自动调用）

- 名称 `read_skill`（计划）；`groups: ["meta"]`、`minTier: "readonly"`、`capabilities: ["fs.read"]`、
  `timeoutMs: 5_000`、`outputBudgetChars: 24_000`（与 `search_files` 同量级）。
- 入参：`{ name: string, path?: string }`。`path` 省略 = 返回 `SKILL.md` 正文；给了 = 返回 `references/<path>` 的内容（3.1 的边界规则）。
- **只允许当前 Bot 已启用的技能**：`ctx.skills`（照 `ctx.memory` 的注入方式，`turn.ts:1593`）按 `agentId` 取；未启用 → `ToolError("NOT_FOUND", "这个技能没有给这个 Bot 启用")`。
  `references/` 越界 → `ToolError("BAD_ARGS", ...)`；正文超 8KB → 明确报「正文超过 8KB 上限」。
- **不改变当轮工具集**（见 3.4），也不得触发任何执行；`scripts/` 里的文件一律拒绝读（B1 不执行技能脚本）。
- 登记：`tools/src/all-tools.ts:26` 的数组加一行（新增工具只改这一处 + 新文件，见该文件注释）。

## 3.7 设置页与输入框 `/` 细则（前端与 E2E 闭环）

**设置页「技能」一节**（`features/skills/`，注册进 `settings-panel.tsx:543-566`，插在 Rules 之前/之后都行）：
- 列表字段：`name`、`description`（截两行）、`tags`、声明工具（带 tier 徽标：超出当前档位的标灰）、
  来源路径、正文大小（`x.x KB / 8KB`）、启用开关（按当前 Bot）、异常徽标（`body_too_large` / `missing_name` /
  `name_mismatch` / `missing_frontmatter` / `bad_frontmatter` / `empty_body` / `missing_skill_md`）。
- **「文件不在了」行**：`missingFile: true` → 只允许「停用」与「清理记录」，**不显示正文/启用**；
  顶部给一个「重新扫描」按钮（`GET /v1/skills` 天然就是重扫，点了再拉一次即可）。
- 删除磁盘技能：二次确认（弹 `ArchiveConfirm` 同款），文案说明「会删除 `<路径>` 下的文件，且清掉所有 Bot 的启用关系」。
- 导入：`<input type=file webkitdirectory>` → 读文本 → `POST /v1/skills/import`；成功后就地刷新列表（不整页重载）。
- 正文查看：只读 `pre`（等宽、可复制），顶部显示 `ignoredKeys` / `unknownTools` 的黄色提示。

**输入框 `/`**（`App.tsx` 的 composer，`:3091-3130` 的联想列表是模板）：
- 触发条件 [文档未定] 裁决：光标前的 `/` 必须在**行首或空白/换行之后**，且 query 不含空白；
  这与 `@`（`mentions.ts:36` 任意位置触发）**不同**——`/` 是路径分隔符，任意位置触发会把 `src/App.tsx`、`1/2` 都当成候选。
- 键位：`↑/↓` 移动、`Enter` 选中（`Shift+Enter` 仍是换行）、`Esc` 只关列表不清草稿（沿用 `App.tsx:3230-3249` 的分层：Enter 选中 + Esc 分层）、
  点击用 `onMouseDown`（失焦陷阱，见 `:3163`）。
- 插入格式：`/<id> `（尾部一个空格，同 `applyMention` 的理由 `mentions.ts:76-82`），光标放到空格后。
- 数据：技能清单在**首次打出 `/` 时才拉**（`GET /v1/skills?agentId=`），空列表时**不弹**列表也不拦截按键。
- **预算**：候选列表组件请放懒 chunk（`features/skills/` 里导出一个 `SkillPalette`，`lazy()` 引入），
  `App.tsx` 只放一个纯函数（`slashQueryAt`）+ 开合状态；目标增量 ≤ 1.5KB gzip。当前余量 13.5KB
  （`bundle-budget` 实测 106.5/120），超了先砍候选组件样式，不动 `BUDGET_KB`。

## 3.8 参考签名速查（照着写、别另发明）

| 用途 | 位置 / 签名 |
| --- | --- |
| 路由骨架 | `routes/rules.ts:69` `createRuleRoutes(deps): Hono`；挂载 `app.ts:2365` `mountRules(app, {...})` |
| 错误体 | `makeProblem("NOT_FOUND" \| "VALIDATION_FAILED" \| "CONFLICT", { detail, context? })`（`protocol/src/problems.ts`） |
| 协议对象 | `protocol/src/rules.ts:24` `Rule = z.object({...})` + `RuleList`（`:61`）；列表用 `RuleList.parse(...)`（`routes/rules.ts:83`） |
| 仓储 | `store/src/rules.ts:78` `createRulesRepo(db)` → `RulesRepo = ReturnType<...>`；`CreateRuleRowInput`（`:69`）省略可选字段写法 |
| 迁移 | `store/migrations/0029_*.sql`，`migrate.ts:19-36` 自动发现按号升序；文件注释写「为什么」 |
| 回合依赖 | `turn.ts:114-176` `RunTurnDeps`（`memory?: (agentId) => MemoryHandle` 就是 skills 句柄的模板） |
| 工具上下文 | `tools/src/types.ts:210-240` `ToolContext`；注入点 `turn.ts:1577`/`:1593` |
| 工具定义 | `tools/src/builtin-search.ts:44-58`；登记 `tools/src/all-tools.ts:26` |
| 发送路由 | `app.ts:2219`；`appendUserMessage` 调用 `:2300`；`runReplies` 入参 `:2310`；群聊逐 Bot 回合 `:1085-1120` |
| 系统提示 | `app.ts:646 systemPromptFor` → `:700 composeSystemPrompt`，末行已固定追加 `TOOL_NARRATION_RULE`（`:712-714`）——技能清单加在 `identity` 之后、`TOOL_NARRATION_RULE` 之前 |
| mention 参照 | `lib/mentions.ts:32 mentionQueryAt` / `:51 matchMentionTargets` / `:65 applyMention`；`App.tsx:680-700` 的 state + `:3207-3260` 的键位 |

## 3.9 B1 必须新增的测试（两步各一半）

- 后端核心：`packages/host/test/skills.spec.ts`（解析/边界/8KB/name_mismatch/references 穿越）＋ `skill-tools.spec.ts`
  （声明 ∩ tier ∩ policy，且「未启用的技能不可 read」）＋ `skill-invoke.spec.ts`（`/id args` 只认第一个 token；
  群里 @ 点名用原文；`skill_body` 进历史而不改前几轮）。
- 前端闭环：`features/skills/*.spec.ts`（SSR 渲染异常态）、`e2e/skills.spec.ts`（设置里启用 → `/` 出现 → 发送 →
  模型侧收到正文（mock 脚本断言）→ 停用后 `/` 不再出现）；`e2e/bundle-budget.spec.ts` 必须继续绿。
- 回归红线：`turn.ts` 改完必须整套 `pnpm -r test` 绿（尤其 `retry.spec.ts` / `group.spec.ts` / `crash-safety.spec.ts`），
  因为 `historyContent` 与 `toolsFor` 是老行为的公共路径。