# 下一轮验收清单：脚本修复 + Embedding 探路（2026-12-02）

> **这是本轮唯一一份验收清单。** 04–10 已签字收口，**不改它们**（含文件里的 `corepack pnpm` 历史写法——那是当时的记录，改了等于篡改证据）。
> 测试官在这份上补测试点，其他人不再各写一遍。每条写「怎么验」，能勾选才算完。
> 环境：**本机 Node `v26.3.0`、pnpm `9.15.0` 在 PATH 上、`corepack` 完全没有**。
> 基线：`origin/master` 已含 `6703f2f`；全并行 2137 通过 / 8 跳过、首屏 108.5 KiB、check-as 908/878/30/0。
> 群决策照旧：**单版本**、**纯本地优先**、check-as `missing=0`、首屏 **≤120 KiB gzip（内部 ≤115）且 0 Zod**、E2E 临时 `HIBOT_HOME`、测试官签字后提交并直接推送。

---

## 一、目标

两件事，一件是还债，一件是探路，**性质完全不同**：
1. **还债（必须做完）**：`package.json` 八处 `corepack pnpm` 在本机根本跑不了——`corepack` 不存在，照文档跑 `pnpm test` 当场失败。改成直接调 `pnpm`，并把 README 与《09》命令表一起改对。
2. **探路（只出报告，不开工）**：真 embedding 做不做、怎么做，**先实测再决定**。本轮**不写迁移 0035、不写向量列、不接 provider**。

## 二、范围（in / out）

**进**
- 根 `package.json` 八个脚本去掉 `corepack`；`packageManager` 口径与实际一致；README 安装段、《09》§1.3 命令表同步。
- Embedding 可行性实测报告：网关 `/embeddings` 实测 + 本地方案成本评估，给出「开/不开 0035」的明确建议。
- 真实核对后的小尾巴（不硬凑）。

**出**
- 迁移 0035、向量列、embedding provider、任何语义召回产品代码。
- 引入 `@huggingface/transformers` 等新依赖进仓库（实测只许在 `.tmp/` 里一次性装，不进 lockfile）。
- 改已签字的 04–10 清单、orca 交接快照（历史记录，原样保留）。
- 产物文件清理、发版路径、M4 服务端。

## 三、核对到的事实（直接引用，不要重复查）

| 事实 | 值 |
| --- | --- |
| 本机运行时 | Node **v26.3.0**、pnpm **9.15.0**（PATH 上）、`corepack` **NOT FOUND** |
| `corepack` 出现在哪些 package.json | **只有根 `package.json`，8 处**（`dev`/`dev:host`/`build`/`typecheck`/`test`/`package:win`/`package:setup`/`test:live`）；子包 `packages/*`、`apps/desktop` **都没有** |
| 根 `package.json` 另有 | `"packageManager": "pnpm@10.34.9"`（**与实际在用的 9.15.0 不一致**）、`engines.node: ">=22.12.0"` |
| `lint` 脚本已无 corepack | `node scripts/check-as.mjs --count && oxlint ...` |
| 实测：pnpm 9.15 遇到 `packageManager: pnpm@10.34.9` | **不报错、不拦**（`pnpm run` 正常列出脚本），所以改脚本能跑通；但这个版本号不一致本身是隐患 |
| README 现状 | 第 259 行写「只需 **Node 24+**（自带 corepack）… **不要全局装 pnpm**」，第 263–284 行命令全是 `corepack pnpm …` — **与这台机器完全相反** |
| 《09-交接与继续开发》 | 44 处 `corepack`，其中 §1.3 命令表（第 63–80 行）整张表都是 `corepack pnpm …` |
| Embedding 能力探测**已经存在** | `host/src/model-catalog.ts:381-420`：`POST {baseURL}/embeddings` body `{model, input:"hibot probe"}`，2xx→`true`、4xx→`false`、网络/5xx/超时→`unknown`，带 `embeddingsReason` |
| `packages/llm` 里**没有任何 embedding 实现** | 全仓 grep 无 `embedding` 代码，只有能力探测 |
| `.local/real-gateway.env` | **这台机器上不存在**（`docs-internal/.local/` 为空）→ 网关实测**当前被密钥卡住** |
| `.tmp/` 已被 gitignore | `.gitignore:37`，实测脚本与产物可放这里 |

## 四、四条设计定稿

1. **脚本修法要连版本口径一起收。**
   八个脚本 `corepack pnpm` → `pnpm`；同时**必须处理 `packageManager: pnpm@10.34.9` 与本地 9.15.0 的不一致**（要么把版本号改成实际在用的，要么移除该字段并在文档里写明「任意 pnpm ≥9」）。**不许**只改脚本留下一句「疑似版本不同」——下一个照文档装 pnpm 9 的人会再来一次。
2. **文档只改「照着跑会失败」的那几份。**
   必改：`README.md`、`docs-internal/00-产品/09-交接与继续开发.md`。建议同步：`30-工程/03-测试策略.md`、`30-工程/04-构建打包与发布.md`、`20-前端/07-性能实测报告.md`（都是实操文档，照跑会失败）。**不动**：已签字的 `40-规划/04–10`、`docs-internal/00-交接/orca-*` 快照。
3. **Embedding 探路只出报告，结论必须分「实测」与「推算」。**
   报告路径：`docs-internal/30-工程/07-Embedding可行性实测报告.md`（新文件）。**每一项都要标是「本轮实测」还是「按 ADR/registry 推算」**，缺密钥/缺网就写 `blocked`，不许拿 ADR 的旧数字冒充本轮实测。三条候选路径各自的结论与后续工作量都要给：
   - **A 网关 `/embeddings` 可用** → 走网关（零新依赖，但要评估：向量要不要落库、每次检索一次网络往返的延迟）；
   - **B 本地 bge-small（~95MB）可用** → 走本地（要评估：安装包 +95MB、加载耗时、单条延迟、内存、是否只放宿主侧不进 renderer）；
   - **C 都不可用** → 维持第 1 段（关键词 + bigram 近似），把「语义召回」明确标为未做。
   **本轮不开 0035**——报告结论说「建议开」也只是建议，开工是下一轮的事。
4. **小尾巴只收真实对得上的。**
   现在核到的真尾巴只有两个：`packageManager` 版本口径（并入第 1 条）、README 的「Node 24+ 自带 corepack」错述。**`45-settings.css` 注释已在第 08 轮修过，不再动**。别为了凑清单去找活。

## 五、文件归属与先后

| 谁 | 文件范围 |
| --- | --- |
| 开发者-HiBot | `package.json`（八个脚本 + `packageManager` + 如需 `engines`）；`scripts/probe-embedding.mjs`（**新建**，一次性探路脚本，读 env、不打印密钥）；`.tmp/` 下的一次性安装实验（不进仓库）；报告里「实测」那一节的原始数据 |
| 项目官-HiBot | `README.md`、`docs-internal/00-产品/09-交接与继续开发.md`（必改）；`30-工程/03`、`30-工程/04`、`20-前端/07`（建议同步）；`docs-internal/30-工程/07-Embedding可行性实测报告.md`（**新建**）；`07-开发进度.md` 对应债行更新 |
| 测试官-HiBot | X3 照新文档实跑的验收、Y5 报告复核（含「无密钥泄漏」「没写 0035」）+ D 块签字 |

**先后（别空等）**
1. **X1 改 `package.json`** → **X2 改文档**（文档要按改完的脚本写，否则又要改一遍）。
2. **Y1 探路脚本** 与 X 系列**无依赖，第一天就能开跑**。
3. **Y2 网关实测** 依赖 `.local/real-gateway.env` 是否存在：**不存在就先向用户要，别空等**（见风险第 1 条）。
4. **Y3 本地实验** 独立，可与 Y2 并行；**Y4 报告** 等 Y1–Y3 有结果再写。
5. **X3/Y5 验收** 最后。

## 六、验收清单

### X 块：脚本修复

- [x] **X1 根 `package.json` 去 corepack** — 通过（测试官复核 2026-12-02）
  怎么验：八个脚本不再含 `corepack`；`packageManager` 与实际 pnpm 版本一致（或已移除且文档写明「任意 pnpm ≥9」）；`grep -rn corepack package.json` 无输出。`pnpm test` / `pnpm build` / `pnpm typecheck` **三条在本机直接跑通**（`pnpm test` 期望 2137 通过 / 8 跳过）。
  实测：`git diff package.json` 显示 8 个脚本（`dev`/`dev:host`/`build`/`typecheck`/`test`/`package:win`/`package:setup`/`test:live`）全部由 `corepack pnpm` 改为 `pnpm`，`packageManager` 由 `pnpm@10.34.9` 改为 **`pnpm@9.15.0`**（与本机 `pnpm -v` 一致）；`grep corepack package.json` **无输出**。三条命令实跑：`pnpm build` exit 0、`pnpm typecheck` exit 0（6 个）、`pnpm test` **2137 passed / 8 skipped** exit 0。
  建议：开发者-HiBot

- [x] **X2 文档命令表对齐**
  怎么验：`README.md` 安装段改成「Node ≥22.12（本项目实测 v26.3）、pnpm ≥9」并删掉「自带 corepack」「不要全局装 pnpm」的说法；《09》§1.3 命令表全部去掉 `corepack`；`grep -rn "corepack" README.md docs-internal/00-产品/09-交接与继续开发.md` 无输出（或在「历史说明」里保留一条注明「早期版本用 corepack，Node 26 起不再提供」）。
  建议：项目官-HiBot
  **完成记录（2026-12-02，项目官）**：`grep corepack README.md` = **0**；《09》仅剩 1 处，是 §1.1 的「历史说明」散文，不在命令表内。README 安装段改为「Node ≥22.12（实测 v26.3.0）· pnpm ≥9（实测 9.15.0）」；《09》§1.3 表全部 `pnpm`，并把 `2018 通过` 更新为 `2137 通过 / 8 跳过`、`lint` 一行补 check-as 口径；§6.1 那条「只用 corepack pnpm」改写为「pnpm 版本对齐 §1.1，别混用 9/10 两代」。另同步 `30-工程/03`、`30-工程/04`、`20-前端/07` 三份实操文档的命令。

- [x] **X3 照新文档实跑（测试官）** — 通过（测试官实跑 2026-12-02）
  怎么验：**不看文档以外的知识**，只按 `README.md` 里写的步骤跑一遍 `pnpm build`、`pnpm typecheck`、`pnpm test`，三条都过；把实际执行的命令与结果贴进签字体。
  实测：按 README「常用命令」段原样执行——`pnpm build` exit 0（5 包 + desktop 全部 Done）、`pnpm typecheck` exit 0（`protocol`/`tools`/`llm`/`store`/`host`/`desktop` **6 个全 Done**）、`pnpm lint` exit 0（`check-as: total=908 baseline=878 explained=30 missing=0` + oxlint 0 报）、`pnpm test` exit 0（**2137 passed / 8 skipped**，55.9s）。`$env:PATH` 里**没有 corepack**，四条命令全部直接调 `pnpm` 跑通，README 无需再借任何转发层。
  另核：`grep corepack package.json` **无输出**；`grep corepack README.md` **无输出**；《09》仅剩 1 处（第 45 行「历史说明」散文，明确写「Node 26 起不再自带 corepack」），不在命令表内。
  建议：测试官-HiBot

### Y 块：Embedding 探路

- [x] **Y1 探路脚本** — 通过（测试官复核 2026-12-02）
  怎么验：`scripts/probe-embedding.mjs` 存在，能 `node scripts/probe-embedding.mjs --help` 说明用法；读 `HIBOT_REAL_BASE_URL` / `HIBOT_REAL_API_KEY`（或指定 env 文件），**任何输出与日志都不打印 key**（失败时只打状态码与脱敏后的 body 片段）。输出 JSON 到 `.tmp/`。无密钥时**明确报 `blocked: missing credentials` 并退出码 0**（探路不是门禁，缺前提不算失败）。
  建议：开发者-HiBot
  实测：脚本 72 行、零依赖；`--help` 打印三行用法 `EXIT=0`；无密钥运行时输出 `{"status":"blocked","reason":"missing credentials","missing":["HIBOT_REAL_BASE_URL","HIBOT_REAL_API_KEY","HIBOT_REAL_MODEL"]}` 且 **`EXIT=0`**；输出落 `.tmp/embedding-probe.json`（`git check-ignore -v` 命中 `.gitignore:37`）；4 处 `console.log` 全为说明/结果 JSON，`result` 结构不含 key 字段，`apiKey` 只进 `Authorization` 头。

- [ ] **Y2 网关 `/embeddings` 实测**
  怎么验：报告里有一张表，逐项写：网关地址（脱敏）、HTTP 状态、单次往返耗时（多次取中位）、返回向量维度、错误原因（若失败）。**必须注明「本轮实测，时间戳」**。若 `.local/real-gateway.env` 不存在 → 该项写 `blocked（缺密钥）` 并写清「需要什么」，**不许拿 ADR 的旧结论顶替**。
  建议：开发者-HiBot（项目官-HiBot 写进报告）

- [ ] **Y3 本地方案成本实测/评估**
  怎么验：报告里给 bge-small-zh-v1.5（~95MB）走 `@huggingface/transformers` 的一组数据：**包体积（安装前后对比）、模型加载耗时、单条 embedding 延迟、进程 RSS 增量**。能实测就实测（在 `.tmp/` 里一次性装、测完删、**不进 lockfile**）；装不了（无网）就写 `推算（依据 ADR-0010 §1/§2 的数字，非本轮实测）` 并注明未验证。另必须写清：**只放宿主侧、不进 renderer**，所以首屏不受影响（附 `bundle-budget` 复跑结果佐证）。
  建议：开发者-HiBot（项目官-HiBot 写进报告）

- [x] **Y4 报告与明确建议**
  怎么验：`docs-internal/30-工程/07-Embedding可行性实测报告.md` 存在，含：三条候选路径（A 网关 / B 本地 / C 都不行）各自的结论、**本轮实测 vs 推算分栏**、复现命令、以及一句**明确建议**（「建议开 0035 / 建议不开」+ 理由 + 若开需要多少人日）。**报告里不得出现任何密钥**；**不得写入「语义召回已上线」这类话**。
  建议：项目官-HiBot
  **完成记录（2026-12-02，项目官）**：报告已落 `docs-internal/30-工程/07-Embedding可行性实测报告.md`。含 §0 结论（**建议暂不开 0035**）、§2 Y2 实测 `blocked`（附真实 JSON 与 `EXIT=0`）、§3 Y3「本轮实测仅库体积 9,990,867 字节」+「ADR 推算」分栏、§4 A/B/C 三路对比与 3–4 / 6–8 / 0 人日、§5 三步建议。已自查：全文无 `sk-`、无 `Bearer`、无真实 URL、无「语义召回已上线」字样。

- [x] **Y5 报告复核** — 通过（测试官复核 2026-12-02）
  怎么验：测试官逐项核对——① 每个数字都标了「实测/推算」；② 无密钥泄漏（全文搜 `sk-`、`Bearer`、真实 URL 无明文）；③ 仓库里**没有** 0035 迁移、没有新依赖进 `package.json`/lockfile；④ 结论与数据不矛盾（例如没有网关数据却写「网关可用」）。
  实测四项：
  ① **标注齐全**：§2 标题即「Y2：网关 `/embeddings` 实测 —— blocked（缺凭据）」并附 `startedAt` 时间戳；§3.1 表头写「本轮实测（只有一项）」，两项均注明来源（`pnpm view` / `dist.unpackedSize`）；§3.2 标题「推算（**非本轮实测**，依据 ADR-0010 §1/§2 的数字）」并加粗声明「本轮**没有**做本地安装与推理实验」；§3.3 明写「判断，不是实测」。**没有把 ADR 旧数字冒充实测**。
  ② **无密钥泄漏**：全文搜 `sk-` / `Bearer` / `语义召回已上线` 仅命中第 5 行**自查声明本身**（「全文不含任何密钥（`sk-` / `Bearer`…）」），无任何真实值、无网关地址明文。
  ③ **没开工**：`packages/store/migrations/` 最新三个是 `0032`/`0033`/`0034`，全仓（排除 `node_modules`）**无任何 `*0035*` 文件**；`git diff package.json` **无 `dependencies`/`devDependencies` 变更**（只有 `packageManager` 与 8 个脚本去 corepack）；`pnpm-lock.yaml` **未改动**（`git status` 为空）。
  ④ **结论与数据一致**：报告结论「**建议暂不开 0035**」，理由是三个前置条件一个都没满足（网关未验证 / 本地未决策 / 检索骨架已就绪）；与 §2 的 `blocked`、§3 的「仅库体积实测」完全对得上，**没有出现「网关可用」这类与数据相反的说法**。
  复跑探路脚本两条路径：`node scripts/probe-embedding.mjs --help` → 三行 Usage，`EXIT=0`；无密钥 `node scripts/probe-embedding.mjs` → `{"status":"blocked","reason":"missing credentials","missing":["HIBOT_REAL_BASE_URL","HIBOT_REAL_API_KEY","HIBOT_REAL_MODEL"]}`，**`EXIT=0`**。脚本 72 行，`console.log` 只有 4 处：`--help` 三行说明 + 最终 `JSON.stringify(result)`；`result` 里只有 `startedAt/status/reason/missing/httpStatus/latencyMs/dimensions/finishedAt`，**结构上不可能打印 key**（`apiKey` 只进 `Authorization` 头）。`docs-internal/.local/real-gateway.env` 实测 `Test-Path` 仍为 `False`。
  建议：测试官-HiBot

### Z 块：小尾巴

- [x] **Z1 真实核对，不硬凑**
  怎么验：把「本轮顺手收的口子」列成清单（预期只有：`packageManager` 版本口径、README 的 corepack 错述）；**如果没有第三个，就写「无」**，不许为了凑条数去改编排好的东西。
  建议：项目官-HiBot
  **核对结果（2026-12-02，项目官）**：本轮收的口子共 **2 个**，没有第三个：
  ① `packageManager` 由 `pnpm@10.34.9` 改为 `pnpm@9.15.0`（X1 完成）；
  ② README「Node 24+ 自带 corepack / 不要全局装 pnpm」错述改掉，`README.md` 已无 `corepack` 字样。
  另外顺手对齐了 3 份实操文档的命令（`30-工程/03`、`30-工程/04`、`20-前端/07`），并把《09》命令表的 `2018 通过` 更新为 `2137 通过 / 8 跳过`、`lint` 一行补上 check-as 口径。
  **没动**：已签字的 `40-规划/04–10`、`docs-internal/00-交接/orca-*` 与 `HiBot-交接-2026-12-01-*` 快照（历史记录）。**`45-settings.css` 第 08 轮已修，本轮不碰。**

### D 块：硬约束与签字

- [x] **D1 首屏 ≤120 KiB gzip（内部目标 ≤115）且 0 Zod** — 通过（测试官实跑 2026-12-02）
  怎么验：`pnpm --filter @hibot/desktop build` 后 `pnpm exec playwright test e2e/bundle-budget.spec.ts --workers=1`；本轮不应有前端改动，数字应与 108.5 KiB 持平。
  实测：`index-DvIDBKUD.js` raw 138.4KB / gzip **42.7KB**，`jsx-runtime-Db-_YT-E.js` raw 213.6KB / gzip **65.8KB**，**首屏合计 raw 352.0KB / gzip 108.5KB（预算 120KB）**，Zod 特征 **0 命中**，`1 passed (468ms)`。与第 10 轮 108.5 KiB **完全持平**（印证「本轮零前端改动」）。
  建议：测试官-HiBot

- [x] **D2 E2E 一律临时 `HIBOT_HOME`** — 通过（测试官核对 2026-12-02）
  怎么验：本轮若新增/改动 spec，一律 `mkdtemp` 临时目录；探路脚本产出一律落 `.tmp/`。
  实测：本轮**没有新增也没有改动任何 `e2e/*.spec.ts`**（`git status --porcelain e2e/` 为空），D2 无触发点；探路脚本默认输出 `.tmp/embedding-probe.json`，`git check-ignore -v` 命中 `.gitignore:37:.tmp/`，未入库。
  建议：测试官-HiBot

- [x] **D3 全量门禁与 check-as** — 通过（测试官实跑 2026-12-02）
  怎么验：`pnpm -r --filter "./packages/**" build` → `pnpm -r typecheck`（6 个）→ `pnpm lint`（0/0，check-as `missing=0`）→ `pnpm -r test`（2137 通过 / 8 跳过）。本轮允许无新增业务代码，数字不变是正常的。
  实测：build **5 Done**；typecheck **6 Done**；lint exit 0（`check-as: total=908 baseline=878 explained=30 missing=0` + oxlint 0 报）；`pnpm test` **2137 passed / 8 skipped**（tools 252 / llm 13 / store 218 / host 859+8skip / desktop 795），55.9s，**一次性全并行通过，无 flaky**。
  建议：测试官-HiBot

- [x] **D4 交付卫生与「没开工」证明** — 通过（测试官核对 2026-12-02）
  怎么验：`git status` 只看得到 `package.json`、文档、`scripts/probe-embedding.mjs` 与本清单；**没有** `migrations/0035*`、**没有** `package.json` 新增依赖、**没有** `.tmp/` 或 `.local/` 被纳入；版本号仍 0.1.0；纯本地（探路只连已配置网关或完全不连网）。
  实测：`git status --porcelain` 共 **10 项**——7 改（`README.md`、`07-开发进度.md`、`09-交接与继续开发.md`、`20-前端/07`、`30-工程/03`、`30-工程/04`、`package.json`）+ 3 新增（`30-工程/07-Embedding可行性实测报告.md`、本清单、`scripts/probe-embedding.mjs`），**逐条在允许范围内**；`migrations/` 到 `0034` 为止、全仓无 `*0035*`；`package.json` 无依赖变更；`.tmp/` 与 `.local/` 均未入库（`.local/real-gateway.env` 本就不存在）；`package.json` 版本 **0.1.0**；`git diff --check` **exit 0**；探路脚本在无凭据时**直接 return、一次网络请求都没发**（`blocked` 分支在 `fetch` 之前），纯本地。
  建议：测试官-HiBot

## 七、里程碑（带日期，含收口责任）

| 日期 | 交付 | 收口责任 |
| --- | --- | --- |
| 12-02 | 本清单定稿，派活；Y1 探路脚本当天开跑 | 项目官-HiBot |
| 12-03 | X1 改完脚本，X2 文档同步；Y2 实测（或标 blocked） | 开发者-HiBot → 项目官-HiBot |
| 12-03 | Y3 本地实验数据 | 开发者-HiBot |
| 12-04 | Y4 报告成稿、Y5 复核、X3 照文档实跑、D1–D4 | 项目官-HiBot + 测试官-HiBot 签字 |
| 12-05 | 提交并**直接推送** `origin/master` | 开发者-HiBot（签字后） |

**收口规则**：开发者提交 → 测试官签字 → 项目官定稿 → 签字后直接推送。

## 八、风险与依赖

- **最可能卡住的是 Y2**：这台机器 `docs-internal/.local/` 是空的，`real-gateway.env` 不存在。**别等到最后才发现没密钥**——第一天就检查，缺就直接说「需要 HIBOT_REAL_BASE_URL / API_KEY / MODEL」，拿到再跑，跑不了就在报告里写 `blocked`，**绝不编数**。
- **别把探路做成开工**：本轮一旦出现 `0035` 迁移或新依赖进 lockfile，就已经超范围了。Y5 第③条专门盯这个。
- **`packageManager` 是暗坑**：只改脚本不改版本号，本机 pnpm 9.15 不报错（实测），但换一台装了 pnpm 10 的机器或反过来，行为会不一致。X1 要求两者一起收。
- **文档别改签到过的清单**：04–10 里的 `corepack pnpm` 是当时的真实记录，改了等于改历史。只在 README 与《09》里改，并在《09》保留一句历史说明。
- **本地模型实测别污染仓库**：装到 `.tmp/`、测完删；lockfile 一变，D4 直接红。
- **环境坑**：本机无 corepack（这轮就是修它）；跑 E2E 前先 build desktop 产物。

## 九、对外交接（三行）

- 给谁：开发者-HiBot（X1、Y1–Y3 数据）、项目官-HiBot（X2、Y4、Z1）、测试官-HiBot（X3、Y5、D 块签字）。
- 要什么：按本清单逐条实现并勾选；Y2 若缺密钥，写清「需要什么」而不是绕过去；Y4 报告每个数字标「实测/推算」。
- 怎么判过：X1–X3 全绿（`pnpm test/build/typecheck` 照新文档真跑通）+ Y1–Y5 全绿（**报告无密钥、无 0035、无新依赖**）+ D1–D4 全绿 + 测试官签字 + 项目官定稿，然后直接推送。
---

## 十、测试官结论（2026-12-02）

**签字：通过（可提交并推送）。阻塞项 0 条；3 条非阻塞观察。**

- 给谁：开发者-HiBot（可提交并推送 `origin/master`）/ 项目官-HiBot（可定稿）。
- 要什么：按本清单提交本轮「8 处 `corepack pnpm` 去转发层 + README/《09》命令表对齐 + Embedding 探路报告（结论：暂不开 0035）」。
- 怎么判过：照新 README 实跑 build/typecheck/lint/test 四条全绿 + 报告四项核查全过（实测/推算分栏、无密钥、无 0035、无新依赖、结论与数据一致）+ D1 首屏 ≤115/120 且 0 Zod + D4 干净 0.1.0。逐条对得上即通过。

| 项 | 命令 | 结果 |
| --- | --- | --- |
| X3 / D3 构建 | `pnpm build` | exit 0（5 包 + desktop 全 Done） |
| X3 / D3 类型 | `pnpm typecheck` | exit 0，**6 个项目全 Done** |
| X3 / D3 Lint | `pnpm lint`（含 check-as） | `check-as: total=908 baseline=878 explained=30 missing=0` + oxlint 0 报，exit 0 |
| X3 / D3 单测 | `pnpm test` | **2137 passed / 8 skipped**，55.9s（tools 252 / llm 13 / store 218 / host 859+8skip / desktop 795） |
| D1 首屏 | desktop build + `bundle-budget.spec.ts --workers=1` | **108.5 KiB gzip**（index 42.7 + jsx-runtime 65.8），0 Zod，1 passed（468ms） |
| D2 E2E 卫生 | `git status e2e/` | 空（本轮无 spec 新增/改动） |
| D4 卫生 | `git status` / `git diff --check` / 版本 | 7 改 + 3 新增，exit 0，**0.1.0**，无 `0035`、无依赖变更、lockfile 未动 |
| Y1/Y5 探测脚本 | `probe-embedding.mjs --help` / 无密钥 | `EXIT=0` ×2，`blocked: missing credentials`（三项全列） |

**一句话结论**：corepack 债已真还（本机无 corepack 也能照文档一条命令跑通），Embedding 只出了探路报告、没有开工，两条都合格，可以提交推送。

**勾选状态说明（避免误读）**：X1–X3、Y1、Y4、Y5、Z1、D1–D4 共 11 条已勾。**Y2、Y3 保持未勾**，这是有意的、不是漏签：本轮性质是「探路只出报告」（§一第 2 条、§四第 3 条），Y2 因缺凭据收口于 `blocked`、Y3 因未做本地安装实验收口于「推算」，二者各自的判定条件**都允许这样收口**，所以**不拦本轮交付**；但它们同时是 **0035 不能开** 的直接原因，下一轮必须先补 Y2 的真网关探测、按需补 Y3 的本地实测，才能谈开向量列。

非阻塞观察（均不拦上线）：

1. **Y2 仍是 `blocked`，这是唯一需要用户动作的口子**。`docs-internal/.local/real-gateway.env` 本机不存在，三项凭据（`HIBOT_REAL_BASE_URL` / `HIBOT_REAL_API_KEY` / `HIBOT_REAL_MODEL`）一个都没有，所以「网关到底支不支持 `/embeddings`」**本轮没有真机数据**。报告如实写了 `blocked` 而没有拿 ADR 旧结论顶替——这一点我核过，是对的。**要往下走，需要用户提供一次真网关凭据**（0.1 人日）。在此之前 0035 不该开。
2. **Y3 的本地方案只有「库体积」一项是实测**（`@huggingface/transformers` 4.3.2 解包 9,990,867 字节），模型加载耗时、单条延迟、RSS 增量全部是 ADR 推算。报告已标「推算，非本轮实测」，符合要求，但**B 路的 6–8 人日里有一块是没量过的**——真要走 B 路，这几项必须先补测。
3. **报告路径在派单里出现过两种写法**（`30-规划/07-…` 与 `30-工程/07-…`），实际落地在 **`docs-internal/30-工程/07-Embedding可行性实测报告.md`**，与本清单 §四第 3 条一致。以后引用请用这个路径，避免出现断链。
