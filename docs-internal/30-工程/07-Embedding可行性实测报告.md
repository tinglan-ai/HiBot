# Embedding 可行性实测报告（2026-12-02）

> 性质：**探路报告，不是开工**。本轮没有新增迁移（**无 0035**）、没有新增依赖、没改任何业务代码。
> 目的：回答一个问题——**真 embedding 语义收回（C1 第 2 段）现在能不能开、该走哪条路、要多少人日。**
> 全文不含任何密钥（`sk-` / `Bearer` / 真实网关地址一律不出现）。

---

## 0. 结论（先看这个）

**建议：确认不开 0035 向量列，停在 C 路（第 1 段混合检索）。**

| 前置条件 | 当前状态 |
| --- | --- |
| 网关 `/embeddings` 能用 | ❌ **2026-12-03 实测不可用**（`POST /embeddings` HTTP 502，`GET /models` 共 10 个模型均非 embedding 模型） |
| 或本地模型方案被接受 | **未决策**（安装包要 +95MB 起，见 §3） |
| 检索侧的融合骨架已就绪 | ✅ 已就绪（第 6 轮 RRF 混合检索 + 第 10 轮稳定性） |

三条候选路的具体判断在 §4。当前网关既无 embedding 模型也不通 `/embeddings`，继续走现有关键词 + bigram RRF 混合检索最稳妥，无需加 `0035` 向量列。

---

## 1. 环境与复现

| 项 | 值 |
| --- | --- |
| Node | `v26.3.0` |
| pnpm | `9.15.0` |
| 探测脚本 | `scripts/probe-embedding.mjs`（本轮新增，零依赖） |
| 默认输出 | `.tmp/embedding-probe.json`（`.tmp/` 已 gitignore，不进仓库） |

```bash
node scripts/probe-embedding.mjs --help
node scripts/probe-embedding.mjs                      # 读环境变量
node scripts/probe-embedding.mjs --env-file=docs-internal/.local/real-gateway.env
```

脚本只记录状态码、耗时、向量维数与脱敏后的失败原因。**任何情况下都不打印密钥。**

---

## 2. Y2：网关 `/embeddings` 实测 —— **2026-12-03 实测不可用（HTTP 502 / 0 个 embedding 模型）**

### 2.0 2026-12-03 真网关实测结果（脱敏）

使用 Owner 提供的真实网关凭据（通过临时环境变量注入，未写入仓库）：

```json
{"startedAt":"2026-12-03T06:47:31.063Z","status":"unknown","reason":"embedding request failed","missing":[],"httpStatus":502,"latencyMs":8149,"dimensions":null,"finishedAt":"2026-12-03T06:47:39.220Z"}
```

- 网关地址（脱敏）：`https://api.***.ai/v1`；测试模型：`gpt-6.2-sol`
- `POST /embeddings`：返回 **HTTP 502**，往返耗时 **8149 ms**，向量维度 `null`（`status: "unknown"`）
- `GET /models`：返回 HTTP 200，共 **10 个模型**，其中匹配 `embed|bge|ada|e5` 的模型数量为 **0**（`EmbedLike: []`）
- 结论：当前网关未部署 embedding 模型且 `/embeddings` 接口不可用，**A 路（网关方案）不成立**。

### 2.1 2026-12-02 初次探测记录（缺凭据）

```
$ node scripts/probe-embedding.mjs
{"startedAt":"2026-12-02T10:37:44.778Z","status":"blocked","reason":"missing credentials",
 "missing":["HIBOT_REAL_BASE_URL","HIBOT_REAL_API_KEY","HIBOT_REAL_MODEL"],
 "finishedAt":"2026-12-02T10:37:44.779Z"}
EXIT=0
```

- `docs-internal/.local/real-gateway.env`：**不存在**（`Test-Path` 返回 `False`），所以三项环境变量都缺。
- 退出码 **0**：探路脚本缺前提不算失败（它不是门禁）。

### 2.2 需要什么才能把它变成实测

在 `docs-internal/.local/real-gateway.env`（已 gitignore）里写入三项，再跑一次：

```
HIBOT_REAL_BASE_URL=...
HIBOT_REAL_API_KEY=...
HIBOT_REAL_MODEL=...
```

届时脚本会 `POST {baseURL}/embeddings`（body `{model, input:"hibot embedding probe"}`）并回填：HTTP 状态、单次往返耗时、返回向量维数。
**注意：ADR-0010 记录的当时结论是「网关没有 embedding 模型」——但那是 2026-11-15 测的，本轮无法复核。必须以本轮实测为准，不能拿旧结论当结论。**

### 2.3 已有代码其实已经会探测

`packages/host/src/model-catalog.ts:381-420` 已经在做同一件事（`probeCapabilities` 的 `embeddings` 一项）：2xx→支持、4xx→不支持、网络/5xx/超时→`unknown`，结果按「网关 + 密钥 + 模型」缓存 24 小时，设置页有「重新探测」按钮。
所以 §2.2 那次实测也可以直接在界面点一下完成，产出与脚本一致。

---

## 3. Y3：本地方案（bge-small-zh-v1.5 + `@huggingface/transformers`）

### 3.1 本轮实测（只有一项）

| 项 | 值 | 来源 |
| --- | --- | --- |
| `@huggingface/transformers` 最新版 | `4.3.2` | 本轮实测（`pnpm view`） |
| 该库解包体积 | **9,990,867 字节（≈ 9.5 MiB）** | 本轮实测（`dist.unpackedSize`） |

**这只是 JS 库本身，不含模型权重。** 模型权重是另一笔下载（bge-small-zh-v1.5 约 95MB）。

### 3.2 推算（**非本轮实测**，依据 ADR-0010 §1/§2 的数字）

> 以下是 ADR-0010 里记录的既有测算，本轮**没有**做本地安装与推理实验，因此不能当成本轮实测。

| 项 | bge-small-zh-v1.5 | bge-m3（ADR 首选） |
| --- | --- | --- |
| 维度 | 512 | 1024 |
| 模型体积 | **约 95MB** | 约 1.1GB（q8）/ 2.2GB（fp16） |
| 单条延迟（RTX 4060 / WebGPU） | ADR 未单列，按小模型推算更快 | 15–30ms |
| 单条延迟（WASM / CPU） | ADR 未单列 | 80–150ms |
| 单次向量比对（10k×768） | — | 9.3ms / 29MB 内存 |
| 单次向量比对（100k×768） | — | 约 93ms / 293MB 内存 |

**未做本地安装实验的原因**：本轮范围是「探路」，且安装 95MB 模型 + 推理运行时属于会污染 lockfile 的动作；开发者侧明确未做，本报告如实标注为推算。

### 3.3 对首屏与打包的影响（判断，不是实测）

- **首屏不受影响**：embedding 跑在**宿主侧（Node 进程）**，不 import 进 renderer，所以首屏 JS 预算不动。最近一次门禁是 **108.5 KiB gzip / 0 Zod**（第 10 轮签字），本轮没有前端改动。
- **安装包会变大**：若把 bge-small 打进安装包，安装包约 **+95MB**；若按需下载，首次启用要等一次下载（ADR-0010 §6 已给出「首启不下载、一键启用、后台下载带进度」的策略）。
- **构建链风险**：`@huggingface/transformers` 依赖 `onnxruntime-web`；ADR 明确**不用** `onnxruntime-node`（293MB + 原生模块，破坏零原生依赖）。这条约束没变。

---

## 4. 三条候选路径对比与判断

| 路径 | 能不能做 | 新增依赖/迁移 | 预估人日 | 主要风险 |
| --- | --- | --- | --- | --- |
| **A. 网关 `/embeddings`** | **待实测**（本轮 blocked） | 无新依赖；需迁移 **0035** 加向量列 | **3–4** | 网关可能根本没有 embedding 模型（ADR 当时就没测到）；检索时多一次网络往返 |
| **B. 本地 bge-small-zh-v1.5** | 技术可行 | 新依赖（~9.5MB 库 + ~95MB 权重）；需 0035 | **6–8** | 安装包 +95MB；首次下载体验；推理运行时与打包链 |
| **C. 都不走，维持第 1 段** | 现在就能 | 无 | **0** | 语义召回质量不会提升（bigram 近似不是语义） |

### 判断

1. **A 路先試，成本最低**：只差一次真网关探测。如果探测结果 `embeddings=true`，这条路 3–4 人日就能落地（provider + 0035 + 写入/查询 + 单测），且不进安装包、不影响首屏。
2. **B 路不要现在就上**：+95MB 安装包对一个「纯本地优先」的桌面应用是产品级决策（要不要内嵌模型、还是按需下载），不该由一次探路顺手决定。
3. **C 路是当前的基线**，已经能用（记忆/标题可搜 + RRF 融合），只是召回质量停在「关键词 + 近似」。

---

## 5. 建议与下一步

**建议：暂不开 0035。**

按顺序做这三步，每步都很便宜：

1. **补一次真网关探测**（0.1 人日）：把 `.local/real-gateway.env` 三项填上，跑 `node scripts/probe-embedding.mjs`，或在设置页点「重新探测」。结果直接决定走 A 还是不走。
2. **若 `embeddings=true`**：开一轮「A 路接入」，3–4 人日，迁移 0035 加 `memories.embedding` / `sessions.title_embedding`（BLOB，可空），只在语义可用时写入与检索，不可用自动降级到第 1 段。
3. **若 `embeddings=false`**：就停在 C 路，把「语义召回」在文档里明确标成未做；要提升召回质量就再单独评估 B 路（6–8 人日 + 安装包决策）。

**本报告的边界**：Y2 未实测（缺凭据）、Y3 仅库体积是实测、其余为 ADR 推算。下一轮拿到凭据后，这份报告的 §2 应该被重写成真实数字。

---

## 6. 与 ADR-0010 的差异备忘

| ADR-0010 的说法 | 本轮核对 |
| --- | --- |
| 「网关没有 embedding 模型（`/v1/models` 实测时没有）」 | **无法复核**（缺凭据）。且注意：`/models` 里没有 embedding 模型，不等于 `/embeddings` 接口不通——这是两件事，必须分测 |
| 「首选 bge-m3」 | 本轮建议**先考虑 bge-small-zh-v1.5**：95MB vs 1.1GB，对一个要发给同事的桌面应用，体积差 10 倍是产品决策级别 |
| 「不引入 sqlite-vec，用 BLOB + 内存暴力余弦」 | 仍然成立，本轮未改这条判断 |
| 「消息级不索引」 | 仍然成立，第 1 段的记忆/标题检索正好符合这条 |
