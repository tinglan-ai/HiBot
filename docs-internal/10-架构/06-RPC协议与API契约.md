# 06-RPC 协议与 API 契约

> 状态：草案 v0.1 ｜ 最后更新：2026-11-15 ｜ 负责人：Tech Lead
>
> 前置阅读：《10-架构/01-总体架构.md》《ADR-0002 桌面端形态与移动端路径》
>
> **本文档的约束力最高**：渲染器与宿主之间只允许通过本文档定义的契约通信。
> 任何绕过契约的直连（渲染器读数据库、渲染器 import 主进程代码）都是缺陷。

---

## 1. 为什么是 HTTP + SSE，而不是 IPC

| 方案 | 优点 | 缺点 | 结论 |
| --- | --- | --- | --- |
| Electron IPC（`ipcMain/ipcRenderer`） | 零网络开销、类型共享简单 | 绑死 Electron；手机端/PWA 无法复用；调试靠打日志 | ❌ 不用作主通道 |
| WebSocket 自定义协议 | 全双工 | 要自己处理重连/心跳/背压/分片 | ❌ |
| **HTTP 命令 + SSE 事件流** | 浏览器原生、可 curl 调试、天然支持 `Last-Event-ID` 续传、PWA 直接复用 | 命令是请求-响应，推送要走另一条流 | ✅ **采用** |

**唯一例外**：窗口控制（最小化/最大化/关闭/拖拽区）走 preload 暴露的 `window.hibot.window`，
这些是 Electron 独有的、且不需要跨端复用的能力。

---

## 2. 传输层

```
宿主启动 → 绑定 127.0.0.1:0（随机端口） → 写 token 到 ~/.hibot/runtime.json
渲染器启动 → 从 preload 注入的 { baseUrl, token } 读取
```

| 项 | 规定 |
| --- | --- |
| 监听地址 | **只允许** `127.0.0.1`（局域网共享模式见 §7） |
| 鉴权 | 每个请求带 `Authorization: Bearer <token>`；token 每次启动重新生成 |
| Origin 校验 | 必须校验 `Origin` 为 `app://hibot` 或 `http://127.0.0.1:<port>`，否则 403（防浏览器恶意页面打本地端口） |
| 内容类型 | 请求 `application/json`；SSE 响应 `text/event-stream` |
| 版本 | 所有路径前缀 `/v1`；不兼容变更升 `/v2` 并保留 `/v1` 一个版本周期 |
| 超时 | 命令默认 30s（长任务返回 202 + 任务 id，不等） |
| 幂等 | 所有写命令支持 `Idempotency-Key` 头，24 小时内重复请求返回首次结果 |

### 2.1 鉴权中间件的注册顺序是安全边界

宿主用 Hono，**路由匹配按注册顺序进行**：`app.use(前缀, 中间件)` 只对**它之后注册**的路由生效。
路由若先注册，请求进来直接跑处理器、返回响应，中间件根本没机会执行——不是"中间件写错了"，是顺序让它不存在。

**真实事故（2026-11-20，P0）**：任务步骤、预算、导出/导入三组路由（以及后加的群聊摘要）都用 `app.route()` 挂在鉴权中间件**之前**，
于是真宿主上无令牌就能读到：

```text
GET  /v1/export?scope=config  → 200   整库 Bot / 会话 / 消息 / 网关地址
GET  /v1/audit.csv            → 200   全部工具调用审计
PUT  /v1/budget               → 200   能改花钱上限
POST /v1/import               → 400   已经过了鉴权，只差一个合法 body
```

**「只监听 127.0.0.1」不构成防护**：同机任何程序（脚本、还没沙箱化的进程、被感染的插件）都能读走整个库。
绑定地址解决的是"外网能不能连"，不解决"本机能连就能读"。

因此本节把三件事定成契约：

| 规则 | 做法 | 为什么 |
| --- | --- | --- |
| **中间件注册在所有路由之前** | `app.use` 把 `/v1/*` 的鉴权中间件挂在最前面（`buildApp` 里第一批登记之一），**位置本身就是约定**：新路由只能往下加，不能往它上面加 | 这个顺序错误在任何"带 token 的正常调用"里都是绿的，只有从反面问一次才看得见；把约定写进注释与测试，才不依赖下一个人的记性 |
| **豁免必须显式列出，不做通配** | 只有两个：`GET /v1/health`（探活本身就是"还没证明自己是谁"时用的），`GET /v1/avatars/:id`（`<img src>` 带不了 `Authorization` 头；id 是 128px PNG 的 sha256，256 位猜不出来，接口只读、只返回图片；上传接口仍要令牌） | 写「跳过所有 GET」这种豁免，将来每加一个 GET 就是一次静默开口子 |
| **用目录式守卫盯着顺序，而不是逐个写用例** | `packages/host/test/app.spec.ts`：从 `app.routes` 取**全部** `/v1/*` 路由（模板参数换占位值），逐个打**无令牌**请求，任何一条不是 **401** 就把 `METHOD path → status` 列出来判红；两个豁免显式跳过，另断言"取到的路由 > 20 条"，防止守卫自己空转 | 这个 bug 的形状是"新加的路由挂错了位置"。逐个写的用例只覆盖当时想到的那几条，下一条照样漏；目录式把判据变成「所有已注册路由」，漏的那条会在它第一次被注册时就红 |

**变异验证过**：临时在最前面塞一条 `GET /v1/_probe_wrongly_placed`，守卫立刻报 `GET /v1/_probe_wrongly_placed → 200`。
之后新加的 `PUT /v1/settings/permission`、`GET/POST /v1/sessions/:id/summary` 都按这条约定注册在中间件之后，没有例外。

---

## 3. 错误模型（Problem Details）

统一返回 `application/problem+json`，形状固定：

```jsonc
{
  "type": "https://hibot.dev/errors/approval-expired",
  "title": "审批已过期",
  "status": 409,
  "detail": "这条审批请求已超过 24 小时未处理，已被系统撤销。",
  "code": "APPROVAL_EXPIRED",        // 机器可读，UI 用它做本地化与分支
  "retryable": false,
  "context": { "approvalId": "01J..." } // 可选，排障用
}
```

**规则**：

- `title` 与 `detail` 必须是**能直接展示给用户的中文**（不是英文异常信息）。
- `code` 全大写下划线，一旦发布不得改名（UI 依赖它）。
- `retryable` 决定 UI 是否显示"重试"按钮，**不允许 UI 自己猜**。
- 内部异常栈只进日志，绝不进响应。

错误码清单（首版）：

| code | status | 含义 |
| --- | --- | --- |
| `VALIDATION_FAILED` | 400 | Zod 校验失败，`context.issues` 带字段级错误 |
| `UNAUTHORIZED` | 401 | token 无效 |
| `FORBIDDEN_ORIGIN` | 403 | Origin 校验失败 |
| `NOT_FOUND` | 404 | 资源不存在 |
| `CONFLICT` | 409 | 版本冲突（乐观锁） |
| `APPROVAL_EXPIRED` | 409 | 审批超时 |
| `APPROVAL_ALREADY_DECIDED` | 409 | 重复决策 |
| `BUDGET_EXHAUSTED` | 402 | 预算用完 |
| `MODEL_RATE_LIMITED` | 429 | 上游限流，`retryable: true`，`context.retryAfterMs` |
| `MODEL_NOT_CONFIGURED` | 409 | 还没配网关/密钥；detail 直接告诉用户去哪里填 |
| `MODEL_UNAVAILABLE` | 503 | 供应商不可用（模型流/回合失败） |
| `MODEL_GATEWAY_FAILED` | 502 | **宿主代拉 `/models` 被网关拒绝**（超时、非 2xx、形状不对），`retryable: true`，detail 已脱敏。与上一条分开：一个是"模型服务暂时不可用"，一个是"宿主去问清单被拒" |
| `TOOL_TIMEOUT` | 504 | 工具超时 |
| `TASK_NOT_RESUMABLE` | 409 | 任务状态不允许恢复（Bot 已归档、网关没了、会话被删） |
| `INTERNAL` | 500 | 兜底 |

---

## 4. 命令（Commands）

约定：全部是 `POST`（除少数查询用 `GET`），请求体 Zod 校验，返回 `{ data } ` 或 Problem。

> **落地状态（2026-11-15）**：已实现 `/v1/health`、`/v1/events`、`/v1/agents`（GET/POST）、
> `/v1/agents/:id`（PATCH）、`/v1/agents/:id/persona/versions`（GET）、`/v1/agents/:id/persona/rollback`（POST）、
> `/v1/sessions`（GET/POST）、`/v1/sessions/:id`（GET，单会话摘要）、`/v1/sessions/:id`（PATCH 改名 / DELETE 软删）、
> `/v1/sessions/:id/messages`（GET/POST；GET 已支持 `before` 游标分页，首屏 50 条 + hasMore/oldestSeq）、
> `/v1/sessions/:id/messages/:messageId/retry`（POST，内联「重新生成」）、
> `/v1/sessions/:id/interrupt`、`/v1/sessions/:id/participants`（POST）与
> `/v1/sessions/:id/participants/:agentId`（DELETE）、`/v1/sessions/:id/export`（GET，Markdown）、`/v1/search`（GET）、
> `/v1/tasks`（GET）、`/v1/tasks/:id`（GET）、`/v1/tasks/:id/output`（GET）、`/v1/tasks/:id/stop`（POST）、
> `/v1/jobs`（GET）、`/v1/jobs/:id`（GET）、`/v1/jobs/:id/kill`（POST）、
> `/v1/approvals`（GET，带不带 sessionId 都能用）、`/v1/approvals/history`（GET）、`/v1/approvals/:id/decide`（POST）、
> `/v1/grants`（GET）、`/v1/grants/:fingerprint`（DELETE）、
> `/v1/settings/model`（GET/PUT）、`/v1/settings/model/test`、
> `/v1/settings/providers`（GET/POST）、`/v1/settings/providers/:id`（PATCH/DELETE）、
> `/v1/settings/providers/:id/default`（POST）、`/v1/settings/providers/:id/test`（POST）、
> `/v1/settings/providers/:id/models`（GET，带 `refresh`）、
> `/v1/persona/rewrite`（POST）、`/v1/avatars`（POST）与 `/v1/avatars/:id`（GET，免鉴权读图）。
> 下表其余路由是 M1 后半与 M2 的目标态，现在调用会 404。
>
> **本轮（2026-11-15）新增的四组契约**：`GET /messages` 的分页响应形状、`/v1/tasks` 四个接口、
> `POST /messages/:messageId/retry`、`GET /settings/providers/:id/models`。四处都经
> `@hibot/protocol` 的 Zod schema 出口校验——**schema 少一个字段不会报错，会被静默 strip 掉**，
> 所以每次合并后要对着渲染器的读取点核对一遍（本轮真踩了，见《00-产品/07-开发进度》问题 115）。
>
> **向导相关的一个契约增补**：`GET /v1/settings/model` 多了可选字段 `injected`（见 §4.6）。
> 它只表达"宿主怎么装配的"，不表达用户配了什么——**故意不给它配对的写入口**，
> 客户端不能把自己标成 injected。

### 4.1 Agent（Bot）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/agents` | 列表。每项带 `sessionId` / `lastActiveAt`（该 Bot 最近一个会话），界面才能做到"点一下就进去" |
| POST | `/v1/agents` | 创建 `{ name, emoji?, avatar?, persona?, model?, providerId?, tier? }`；重名返回 409 并说明是哪个名字 |
| GET | `/v1/agents/:id` | 详情 |
| PATCH | `/v1/agents/:id` | 改名字/人格/头像/默认模型/网关/权限档位（局部更新；`providerId: null` = 退回默认网关，`avatar: null` = 退回 emoji）。可带 `expectedUpdatedAt`：与库里不一致返回 409，防两个窗口互相覆盖 |
| POST | `/v1/persona/rewrite` | 人格说话式改写 `{ persona, instruction }` → `{ persona }`。**不落库**，只是草稿建议；模型未配置 409，模型出错 503；成功返回完整 Markdown |
| POST | `/v1/avatars` | 上传裁剪好的三档 PNG `{ s32, s64, s128 }` → `{ id }`。宿主验 PNG 签名/IHDR 宽高、单张 ≤2MB，sha256 内容寻址落盘 |
| GET | `/v1/avatars/:id?size=32\|64\|128` | 读取头像图片。**唯一免 Bearer 的读接口**：`<img src>` 带不了 Authorization；id 是 256 位内容哈希、接口只读，宿主只监听 127.0.0.1 |
| DELETE | `/v1/agents/:id` | 删除（软删，30 天后清理工作目录）。**未实现**：仓储已有 `archive()`，等设置页一起开 |
| POST | `/v1/agents/:id/archive` | 归档 |

### 4.2 会话与消息

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/sessions?agentId=&cursor=` | 会话列表（游标分页）。按 Bot 过滤时"我是主 Bot"与"我是参与者"都算——群聊里每个参与者都要能翻到它 |
| POST | `/v1/sessions` | 新建会话。`participantIds` 非空就是群聊：主 Bot 自动入群并排第一，参与者上限 12，已归档/不存在返回 404 |
| GET | `/v1/sessions/:id` | 单个会话摘要（标题 + 参与者）。**重启后按 `agent.sessionId` 恢复就靠它**：没有它顶栏只能显示兜底的「新对话」，群徽标也不亮 |
| POST | `/v1/sessions/:id/participants` | 群里加人 `{ agentId }`；幂等（已在群里返回当前状态），超 12 人 409，已归档 404 |
| DELETE | `/v1/sessions/:id/participants/:agentId` | 请人退群；主 Bot 退不了（409，它是会话归属），不在群里 404 |
| GET | `/v1/sessions/:id/messages?before=&limit=` | 消息历史（**游标分页，按 `seq` 升序返回**）。不传 `before` 取最近一页；`limit` 默认 50、钳 1..200；`before` 必须是正整数（seq），非法值 400 `VALIDATION_FAILED`——**负数/0/小数会让 SQL 条件变成"取全部"或"取空"**，客户端以为在翻页、实际拿到另一段，所以不静默纠正。响应 `{ messages, hasMore, oldestSeq }`，`oldestSeq` 是下一页的游标（空页为 null）。群聊里每条 assistant 消息带 `authorAgentId` |
| POST | `/v1/sessions/:id/messages` | **发消息**（按 `clientMessageId` 幂等；返回 `{ messageId }`，整个过程同步跑完再响应） |
| POST | `/v1/sessions/:id/messages/:messageId/retry` | **重新生成**：不重插用户消息，只按它的原文重跑助手回合（群聊按参与者跑）。校验：会话/消息不存在 404、不是用户消息 400、**该回的人都回完了** 409、会话有挂起回合或正在回复 409、网关未配置 409。失败留下的半截 assistant 不算完成，可重试；`messages.completed_at` 是判据（迁移 **0014**；存量 assistant 按 `created_at` 回填成已完成）。**群聊的 409 判据是数量不是布尔**：`countCompletedAssistantAfter(sessionId, seq) >= responders.length`——一只答完、两只失败时，"存在任意已完成回复"会让用户只能看着半场回复、没有任何入口让剩下的人重来 |
| POST | `/v1/sessions/:id/interrupt` | 中断当前回合 |
| POST | `/v1/sessions/:id/compact` | 手动压缩上下文 |
| GET | `/v1/sessions/:id/summary` | 群聊摘要 `{ summary \| null, staleCount }`。**没总结过是 `summary: null`，不是 404**；`staleCount` 是覆盖点之后还有几条消息，由宿主在同一次读取里算（否则会出现「已是最新、旁边却说还有 3 条」） |
| POST | `/v1/sessions/:id/summary` | **生成**一份摘要：读最近 60 条拼成「谁说了什么」，要求模型回严格 JSON（`text` + `points`）。只允许群聊（单聊 400）、不足 3 条 400（告诉用户先聊几句）、会话不存在/已归档 404。**解析失败不算失败**：整段话原样当 `text`、`points` 空、标 `degraded`。一次真实模型调用，只在这个接口被调时发生 |

**导出接口的完整历史语义（2026-11-15 修，审计 P1）**：

| 项 | 约定 | 为什么 |
| --- | --- | --- |
| `GET /v1/sessions/:id/export` | 返回 `text/markdown; charset=utf-8`，整段对话按消息顺序渲染，群聊按每条消息的 `authorAgentId` 署名，顶部写参与者名单 | 用户要的是"把这段对话发给人 / 存进笔记"，.md 双击就能看 |
| 取历史的方式 | **按 `beforeSeq` 分页翻完整个历史**（`EXPORT_PAGE_SIZE = 1000`），不是 `listBySession(最近 N 条)` | 旧实现取的是**最近** N 条，最早的消息无声消失，而导出的文件看起来和完整版一模一样——数据都在库里，没有理由截断 |
| 上限 | `EXPORT_MAX_MESSAGES = 100000`（原 10000） | 只防几十万条一口气进内存把窗口卡死；正常长对话远远到不了 |
| 真撞上限时 | 在 Markdown **顶部**写一行 `> ⚠️ 这个会话太长了，只导出了最近 N 条消息。` | **截断本身不可怕，可怕的是用户以为导出了全部**。这句话必须进文件，不能只留在服务器日志里 |
| 空标题 | 兜底「未命名对话」 | 没起过名的会话导出后不该是空 H1 |
| 坏片段 | `tool_call` 片段 JSON 解析失败只跳过那一行 | 一条坏数据不该让整个导出 500 |

> 这条修复的教训值得单记：**"看起来完整"比"报错"危险**。旧实现既不报错也不提示，
> 用户拿着一个少了最早几百条的文件去交接，谁都发现不了。凡是"取最近 N 条"的接口
> 用在"要全部"的场景，都必须有一条"是否被截断"的显式信号。

**历史分页的契约细节（2026-11-15，HIB-055）**：

| 项 | 约定 | 为什么 |
| --- | --- | --- |
| 排序 | 按 `seq` **升序**返回一页（`seq` 是会话内单调序号，不是全局 seq） | 界面直接顺序渲染；`created_at` 会在同一毫秒重复，做游标不可靠 |
| 游标 | `before` = 上一页第一条的 `seq`，**不含**它（`seq < before`） | 含进来的话每次翻页都会把上一页的第一条重复显示一遍 |
| `hasMore` | `limit + 1` 探测，不 `COUNT(*)` | 长会话上 COUNT 也要扫一遍索引，而界面只需要一个布尔 |
| `oldestSeq` | 本页第一条的 `seq`，空页为 `null` | 渲染器不必给每条消息加字段，也不用从时间戳反推 |
| 每页条数 | 服务端默认 50、钳 1..200；渲染器固定请求 50 | 首屏与「加载更早」用同一口径，翻页不会忽大忽小 |
| 去重 | 渲染器 `prepend` 按消息 id 去重 | 重试一次失败的分页时，同一批消息可能已经插过了 |
| 水位 | `prepend` **不推进 `lastSeq`** | 历史分页与 SSE 事件流水位是两条独立的进度；混在一起会让重放的 delta 被当成新事件叠一遍 |

**`messages` 每条的字段**：`id, sessionId, role(user|assistant|system), authorAgentId, createdAt, seq, clientMessageId, completedAt, parts[]`。
其中 `seq` 是分页游标、`clientMessageId` 是幂等键（渲染器靠它判断"这条到底落库没有"）、`completedAt` 是回合收尾时间
（`null` = 还在生成，或失败留下的半截回复——可重试）。
> **这三个字段是合并时补上的**：schema 少字段不会报错，Zod 出口 `parse` 会静默 strip 掉 schema 里没有的键，
> 结果是渲染器永远拿不到 `clientMessageId`、永远判成"宿主没收到"→ 重发 → 409。合并后要对着读取点核一遍。

**`seq` 与 `ordinal` 是原子分配的（2026-11-15 修）**：

旧实现是"先 `SELECT MAX(seq)+1` 再 `INSERT`"，读和写跨了事务边界。单进程里 `append` 是同步函数、
两步之间没有 await 点，所以不会撞——但 ADR-0012 允许多窗口，`dev:host` CLI 也可能与桌面端共用同一个库文件。
实测 4 个进程各写 150 条：**旧实现每次都会撞出 1~2 次 `UNIQUE(session_id, seq)`，新实现 5 轮全零冲突、800 条 seq 全唯一**。

现在是一条语句完成：

```sql
INSERT INTO messages (...) SELECT ..., COALESCE(MAX(seq), 0) + 1 FROM messages WHERE session_id = ? RETURNING seq
```

`message_parts.ordinal`（`UNIQUE(message_id, ordinal)`）是同一个坑，一并改掉。
`BEGIN/COMMIT` 保留（`sessions.updated_at` 还要和消息一起落），并写明"调用方不能在已开事务里调 `append`"这条约束。

> **为什么这条对契约重要**：`seq` 是分页游标。撞号时 `INSERT` 直接失败、这条消息根本落不了库——
> 用户看到的是"回复没了"，而不是"顺序错了"。回归测试 `packages/store/test/seq-atomic.spec.ts`
> 用 4 个真实子进程并发 `append`（子进程加载 dist，所以会随实现变红：旧实现 5/5 失败，新实现 5/5 通过）。

### 4.3 审批

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/approvals` | 待办列表。**不带 `sessionId` = 全局**（顶栏「需要你」），带上 = 只看那个会话（会话底部的卡）。`status` 是 `pending`（回合还活着在等你）或 `suspended`（宿主重启过、回合挂起了，决定之后从断点续跑）——两者都算"需要你" |
| GET | `/v1/grants` | 已记住的授权：指纹、工具、范围、当初那次审批的描述、过期时间。用户有权知道自己给了它多少权限 |
| DELETE | `/v1/grants/:fingerprint` | 撤销一条授权。撤销后同一调用必须重新弹审批 |
| POST | `/v1/approvals/:id/decide` | `{ decision: 'once'\|'always'\|'deny' }`。**记住的粒度由服务端在审批卡里给出**（`grantScope`），不接受客户端指定，否则等于让调用方自己决定给自己多少权限。回合还活着时返回 `{ approvalId, decision }` 并唤醒它；回合挂起时返回 `{ approvalId, decision, resumed: true }`，**续跑在响应之后异步进行**（结果走 SSE），接不上（Bot 已归档/网关没了）返回 409 `TASK_NOT_RESUMABLE`——不假装成功 |
| POST | `/v1/approvals/:id/cancel` | 撤回（用户主动取消请求） |

**`ApprovalSummary` 字段（待办、历史、`approval.requested` 事件共用同一形状）**：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `targetPath` | `string \| null` | 参数里 `path`/`cwd` 解析出的**绝对路径**；没有路径参数时为 null，不编造。界面显示并可复制 |
| `impact` | `string` | 一句话说清后果（如「将删除该路径及其全部内容，无法撤销」） |
| `highRisk` | `boolean` | 删除、命令、密钥类文件、系统目录为 true，界面标红 |
| `resumeError` | `string \| null`（可选） | 已批准但续跑失败/跑不起来的原因。落库在 `approvals.resume_error`（迁移 0013），跨重启保留；成功续跑后清空 |

**这四个字段怎么算出来的（HIB-061）**：

- 由宿主纯函数 `describeApproval(toolName, argsRaw, workspaceRoot)` 计算（`packages/host/src/approval-info.ts`）。
  **刻意不读文件系统、不碰数据库**：审批可能来自历史记录，目标路径早就没了，界面仍然要显示它当初要动哪个路径。
- `targetPath` 取参数里的 `path`（其次 `cwd`）用 `resolve(baseDir, …)` 绝对化。**路径不存在也显示**——审批发生在执行之前，
  `write_file` 要新建的文件此刻本来就不存在；**坏 JSON 不编造路径**，退回 `null` 但仍按工具给出影响面。
- `highRisk` = 删除 / 命令 / （路径命中密钥文件或系统目录）。最后一条是关键：**`read_file` 读 `.env` 也标红**，
  "把密钥发给模型"不比删文件轻。
- `resumeError` 不是算出来的，是落库的：启动恢复跑不起来、或续跑中途抛错时写库，成功续跑后清除。

> **影响面不单独落库**：由宿主从 `args_raw` 现算，避免历史记录里存一份会随实现漂移的文案——
> 今天 `delete_path` 的后果是"递归删除"，明天改成"移到回收站"，历史里那句旧话就成了假信息。
> `argsRaw` 仍只在宿主内部使用，DTO 白名单会剔除它，密钥不会进渲染器（测试断言响应里搜不到假密钥）。

**续跑与恢复的并发契约（2026-11-15 修，审计三条 P1）**：

| 场景 | 旧行为 | 现在 |
| --- | --- | --- |
| 同会话有**两条**已批准的断点 | 第一条 `resumeApproval` 立刻占住会话，第二条撞 `busy`，只写一句"重启应用会自动重试"——而用户已经重启过一次了 | 按会话**串行排队**（`sessionRecoveryChains`：会话 id → 链尾 Promise），前一条 await 跑完再起下一条 |
| 会话被断点续跑占住，群聊计划还是 `running` | 没有进程内触发器，要等用户下次重启才补跑；期间「正在输入」已灭，一句解释都没有 | 续跑收尾时调 `pumpTurnPlans(sessionId)`；`planPumps` 做并发闸且后来者拿到**同一趟**的 Promise，恢复链靠它确认"这一轮真补完了"再去处理下一条断点 |
| 第 1 轮挂起未决的断点 + 第 2 轮同一只 Bot | journal 只按 `agentId` 匹配，把第 2 轮的它当成"已由断点接管"记进 `completed_ids`——那只 Bot 一次模型请求都没发，计划却变 `done`，这一轮永远补不回来 | 反查断点所在 assistant 消息的 `seq`，**只接管本轮**（`seq > 本轮用户消息 seq`）的断点 |
| 重试中途进程被杀 | `runReplies` 只有传了 `userMessageId` 才落计划，重试路径没传 → 剩下的参与者永远补不上 | 重试也落计划（用它那条已存在的用户消息 id）；恢复逻辑按该 id 读回原文，不重复落用户消息 |

> 这三条都不会让任何单测变红——它们要"两条断点 / 一次重启 / 跨轮"的组合现场。
> `packages/host/test/recovery-fixes.spec.ts`、`group-recovery-order.spec.ts`、`group-retry-plan.spec.ts`
> 是**手工还原这些现场**的测试，属于本轮少数真正做到"先红后绿"的几处。

**启动扫描回什么、日志说什么（2026-11-20）**：两个 `recover*` 不再返回 `void`，而是
`RecoveryScan { resumed, failed }`——`resumed` 是排进恢复链的**会话数**（每个会话一条串行链，
链里的断点与计划都在链里跑完），`failed` 是**扫描本身**失败的次数（1 = 连库都读不出来）。
`buildApp` 把两边的结果并成一行启动日志：

```text
启动恢复已排队 { checkpointSessions, planSessions, failed }
```

**只记账、不等它**：这两次调用回来时恢复链才刚排上，等下去就是把几十分钟的续跑搬到开窗之前；
恢复失败更不该把宿主起崩。以前"没东西要恢复"和"恢复压根没扫成"在日志里长得一样，现在一眼分得开。
`failed` 只统计**扫描那一刻**能确定的事，不假装知道异步续跑的成败——那是每条会话链自己记日志、
`approvals.resume_error` 自己告诉用户的事。

**`busy` 分支的语义（2026-11-20 修）**：「会话还在回复另一条消息」是**会话级**的判定，
它只挡**这个会话内**排在后面的断点，不影响别的会话（每个会话各排一条独立链，A 忙从来不挡 B）；
而且每一条被挡下的断点都**逐条写原因**（`approvals.setResumeError`），不是只给第一条写一句。
旧实现用 `return` 结束整趟遍历，结果是同会话剩下的几条在界面上是「已批准」却一直没动过操作、
连一句解释都没有，而且把出口那次 `pumpTurnPlans` 一起跳过了（"出这个函数之前一定补过一次计划"
是这里的出口约定）。改成 `continue` 之后这一趟仍只是对一份快照的**一次**遍历，不会空转重试；
真正的重试由「那一轮收尾再触发恢复」或下次启动完成。

> **仍未修的语义缺口（2026-11-20 记下，下一轮单独做）**：会话若被**计划补跑**（`pumpTurnPlans`）
> 占住，而不是被一个普通回合占住，补跑结束时**没有任何东西再触发恢复链**——于是 `busy` 文案里
> 承诺的"等它结束后会自动重试"**不总成立**。它要求"补跑出口也回打一次本会话的断点恢复"，
> 属于改恢复语义，不是顺手能做的补丁。

### 4.4 任务与规则

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/tasks?status=` | 任务列表 |
| POST | `/v1/tasks/:id/stop` | 停止 |
| POST | `/v1/tasks/:id/answer` | 回答任务提出的问题 |
| GET | `/v1/routines` | 定时规则列表 |
| POST | `/v1/routines` | 创建 |
| PATCH | `/v1/routines/:id` | 修改（含启用/暂停/观察模式） |
| POST | `/v1/routines/:id/run` | 立即跑一次 |

> **落地状态（2026-11-15，HIB-066/067 部分）**：当前只实现"后台命令任务"子集，`/answer` 与 routines 尚未实现。
>
> | 方法 | 路径 | 返回 / 语义 |
> | --- | --- | --- |
> | GET | `/v1/tasks?status=active\|done\|all&limit=` | `{ tasks: TaskSummary[] }`；`active` = 仅 `running`，`done` = 所有终态（`<> 'running'`，含 failed/killed/interrupted），`all` = 全部；按 `created_at DESC` 倒序；`limit` 默认 50、钳 1..200；**非法 status 400**（悄悄当成 all 会让「进行中」页签混进已完成任务） |
> | GET | `/v1/tasks/:id` | `{ task: TaskSummary }`；未知 id 404（detail 明说"可能已被删除，或链接里的 id 不对"） |
> | GET | `/v1/tasks/:id/output?offset=` | `{ output, nextOffset, finished, truncated?, note? }`；活 job 走 JobService 按 offset 增量读；`offset` 非有限数退 0、越界钳到 `outputChars`；**已结束且不在内存时**返回 `{ output:"", nextOffset:0, finished:true, note:"宿主重启前的输出不再可读" }`——不假装空输出 |
> | POST | `/v1/tasks/:id/stop` | `{ stopped: boolean }`；幂等，已结束返回 false，未知 id 404。**这里不抢着写状态**：任务行由 JobService 的终态回调改成 `killed`，否则"喊了停但进程还没死"会被记成已经停好 |
>
> `TaskSummary` 字段：`id, sessionId, agentId, agentName, jobId, command, status, createdAt, startedAt, finishedAt, exitCode, outputBytes`。
> `status ∈ running / done / failed / killed / interrupted`。`agentName` 可为 null（Bot 被归档或历史数据没有作者），界面用兜底名。
> **状态怎么来的**：`run_command` 转后台时由工具执行链路插一行 `running`；JobService 的 `onSettled` 回调写终态
> （exited + exitCode 0 → done，非 0 → failed，killed → killed，timedOut → failed）；
> **宿主启动时把上一个进程遗留的 `running` 全部改 `interrupted`**——它的 JobService 已经没了，再显示"运行中"就是撒谎；
> 标 interrupted 而不是 failed，因为用户没让它失败，进程是被关掉的。
>
> **输出不落库**（有 25.6 万字符上限），只记 `outputBytes`。所以重启后任务行还在、输出读不到了——这一点在接口里明说。
>
> 旧的 `/v1/jobs`、`/v1/jobs/:id`、`/v1/jobs/:id/output`、`/v1/jobs/:id/kill` 保留（内存 job 的原语接口），
> 界面和任务中心一律用 `/v1/tasks`。两者的区别要说清：**jobs 是"这台机器上现在还有哪些进程"，tasks 是"用户让 Bot 干过哪些后台活"**。

### 4.5 模型与用量

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/settings/providers` | `{ providers, defaultProviderId }`。每条是 `{ id, name, baseURL, model, keyTail, configured, isDefault }`，**没有 keyId、没有明文** |
| POST | `/v1/settings/providers` | 新建 `{ name, baseURL, model, apiKey? }`；第一个自动成为默认网关 |
| PATCH | `/v1/settings/providers/:id` | 改网关；`apiKey` 省略 = 不动密钥（换密钥时新密文先落盘再删旧的） |
| DELETE | `/v1/settings/providers/:id` | 删网关。删默认或删最后一条返回 409；删成功时它自己的密钥文件一起删 |
| POST | `/v1/settings/providers/:id/default` | 设为默认网关：新建的 Bot 与没单独选网关的 Bot 都用它 |
| POST | `/v1/settings/providers/:id/test` | 用**那个网关自己的地址与密钥**探测 `GET {baseURL}/models`，返回 `{ ok, message, latencyMs? }`；latencyMs 只在真的发出请求时才有（HIB-124） |
| GET | `/v1/settings/providers/:id/models?refresh=1` | 该网关能看到的模型清单：`{ models, fetchedAt, fromCache }`。宿主代拉 `GET {baseURL}/models`（Bearer 密钥，15 秒超时），缓存 `~/.hibot/models-cache.json` 1 小时；缓存键含 providerId + baseURL + keyId 尾号，换密钥/改地址自动失效；同网关并发请求去重。`refresh=1`（也认 `true`）强制重拉。未知网关 404、未配密钥 409、上游失败 502 `MODEL_GATEWAY_FAILED`（detail 已脱敏） |

**模型清单的落地细节（HIB-070b 续，2026-11-15）**：

| 项 | 约定 | 为什么 |
| --- | --- | --- |
| 为什么由宿主代拉 | 密钥只在宿主进程里拼进请求头，响应里只有模型名 | 渲染器拿到明文密钥 = 一次 XSS 就烧掉账单（《30-工程/05》§3） |
| 缓存位置 | `~/.hibot/models-cache.json`，与 `config.json` 同目录 | 备份 dataDir 时一起带走 |
| 缓存键 | `providerId \| baseURL \| keyId 后 8 位` | **换密钥、改地址自动失效**，不需要显式清缓存 |
| TTL | 1 小时；`refresh=1` 绕过 | 模型清单变得很慢，但用户想立刻看到新模型时得有个开关 |
| 并发 | 同一缓存键的飞行中请求共享一次网络调用（`inFlight` Map） | 设置面板一打开可能同时触发两条（用户点得急、两个窗口都开着），不去重网关会被打两次 |
| 写盘 | 临时文件 + `rename` 原子写；写失败只吞掉 | 进程写一半被杀时旧缓存仍完整；清单已经拿到了，缓存坏了不该让用户看不到模型 |
| 坏缓存 | JSON 解析失败 → 当空缓存；单条坏条目只丢自己 | 写到一半被强杀、用户手改坏，都不能让应用起不来 |
| 上游失败 | 直接 502，**不回退过期缓存** | ADR-0008 的"失败用上次缓存"还没实现，已记债；当前至少给出可读原因 |
| 错误码 | `not_found` → 404、`no_key` → 409、`upstream` → 502 | 用错误类型而不是返回联合，路由层没法忽略它 |
| 脱敏 | 上游错误文本先擦 `Bearer …` / `sk-…` / 本次 apiKey 原文再截 200 字 | 有的网关会把请求头原样回显在错误页里 |
| 界面 | 设置面板与 Bot 设置共用 `model-name-field`（输入 + 「获取模型列表」+ `datalist` + 缓存时间/刷新） | 两处各写一套必然漂移 |
| GET | `/v1/models` | 目标态的"能力标记、上下文长度、参考价"清单。**V1 未实现**；当前用上一行按网关拉模型名 |
| POST | `/v1/models/test` | 连通性测试 |
| GET | `/v1/usage?from=&to=&groupBy=agent\|model\|day` | 用量汇总 |
| GET | `/v1/usage/records?...` | 明细（CSV 导出走 `?format=csv`） |

### 4.6 系统

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/health` | `{ status, version, dbVersion, uptime }` |
| GET | `/v1/diagnostics` | 导出诊断包（zip 流） |
| POST | `/v1/settings` | 批量改设置（带 revision 乐观锁） |
| GET | `/v1/settings/model` | `{ configured, baseURL, model, keyTail, injected? }`。**没有明文密钥**，尾号仅供显示。`injected: true` = 模型是宿主注入的替身（开发 / E2E / `HIBOT_MOCK_SCRIPT`），不是用户自己配的网关；**首屏据此决定弹不弹启动向导**——注入的模型本来就能聊，逼用户去填一个他不需要的网关等于把能用的应用挡在门外。省略 = false，老宿主不认这个字段时行为不变 |
| PUT | `/v1/settings/model` | `{ baseURL, model, apiKey? }`；`apiKey` 省略表示不改。地址只接受 http/https |
| POST | `/v1/settings/model/test` | 宿主代发 `GET {baseURL}/models`（不花 token），返回 `{ ok, message }`。**请求由宿主发出，密钥一步都不进渲染器** |
| GET | `/v1/settings/permission` | `{ global, ceiling, source }`。`source: config \| default` 说明当前档位来自 `permission.json` 还是启动参数（界面写「你设置的 / 默认值」） |
| PUT | `/v1/settings/permission` | 改全局档位 `{ global }`。**写盘成功才改内存**（写不进去保持原档并回错），非法枚举值 400 且不进盘；`permission.json` 坏掉时退回启动参数，**降级方向只能是更严**。改完下一条消息就按新档执行，不用重启 |

> 密钥为什么这样设计：渲染器拿到明文 = 一次 XSS 就泄漏 = 会把用户账单烧掉。
> 所以界面只能知道"配没配"和尾号（《30-工程/05-安全与隐私》§3）。
> 发消息时若模型未配置，返回 `409 MODEL_NOT_CONFIGURED`，detail 直接告诉用户去哪里填。

---

## 5. 事件流（SSE）

### 5.1 连接

```
GET /v1/events?since=<lastEventId>
Authorization: Bearer <token>
Accept: text/event-stream
```

服务端响应：

```
id: 10231
event: message.part.delta
data: {"sessionId":"01J...","messageId":"01J...","partId":"01J...","kind":"text","delta":"你好"}

```

**一条流承载全部事件**（单用户场景，事件量可控）。按 `sessionId` 在渲染器侧分发。

### 5.2 事件类型清单

| event | payload 关键字段 | 说明 |
| --- | --- | --- |
| `snapshot` | `{ sessions: [...], agents: [...], pendingApprovals: [...] }` | 连接建立时的快照（仅当 `since` 为空） |
| `message.created` | `sessionId, message` | 新消息（用户或助手） |
| `message.part.delta` | `sessionId, messageId, partId, kind, delta` | 流式增量（text / reasoning） |
| `message.part.completed` | `...partId` | 片段结束（可触发最终 Markdown 解析） |
| `message.completed` | `sessionId, messageId, usage` | 整条消息完成 |
| `agent.typing` | `sessionId, agentId, active` | 某只 Bot 正在组织回复（true）/ 这一轮结束（false）。**群聊并行时多只同时为 true**，界面据此显示「小周 正在输入…」；并发池开跑前先把前 N 只的 true 全部发完再开跑，避免「第一只都出字了第二只才亮灯」；false 在成功/失败/中断的 finally 里都会发 |
| `tool.started` | `sessionId, toolCall` | 工具开始 |
| `tool.output` | `sessionId, toolCallId, chunk` | 工具输出流（有上限） |
| `tool.completed` | `sessionId, toolCallId, result, durationMs` | 工具结束 |
| `approval.requested` | `approval` | 需要用户批准 |
| `approval.resolved` | `approvalId, decision, by` | 已决策（跨端同步） |
| `task.updated` | `task` | 任务状态变化 |
| `task.report` | `taskId, report` | 结构化汇报 |
| `routine.run` | `routineId, run` | 规则运行记录 |
| `agent.updated` | `agent` | Bot 配置变化（跨窗口同步） |
| `usage.updated` | `{ agentId, day, costMicros }` | 用量变化（节流 5s） |
| `health.warning` | `{ code, message }` | 非致命告警（如模型降级、磁盘紧张） |
| `error` | `{ code, message, retryable }` | 流级错误 |

### 5.3 续传与去重

- 服务端为每条事件分配全局单调 `seq`（SQLite 自增即可），作为 SSE `id`。
- 客户端重连时带 `Last-Event-ID`，服务端从该 id 之后重放。
- **重放上限**：最多重放 2000 条；超过则下发新的 `snapshot` 并重置。
- 客户端 reducer 必须幂等：同一 `partId + seq` 的 delta 重复到达不得重复追加。

### 5.4 批量与节流（性能关键）

- 服务端把 16ms 内的 delta 合并成一个事件（`delta` 为拼接后的字符串）。
- `usage.updated` 5s 节流；`agent.updated` 100ms 节流。
- 单个事件 payload 上限 256KB；超过则写 blob 并只发引用。

---

## 6. 契约的代码落地

```
packages/protocol/
├── src/
│   ├── events.ts      // 事件 Zod schema + 类型（服务端 emit / 客户端 parse 共用）
│   ├── commands.ts    // 命令请求/响应 schema
│   ├── problems.ts    // 错误码枚举 + Problem 类型
│   └── index.ts
```

**规则**：

1. 服务端**必须**用同一个 Zod schema 校验出口数据（`parse` 而非 `as`）。
2. 客户端**必须**用同一个 schema 校验入口数据（防止旧宿主 + 新 UI 的错位）。
3. 契约变更 = 改 schema + 加一个契约测试；契约测试用录制的真实事件 fixture 回放。
4. 不允许在 UI 里写 `event as any`。

---

## 7. 局域网/远程模式（为手机端与共享宿主预留）

| 项 | 本机模式 | 共享模式 |
| --- | --- | --- |
| 监听 | `127.0.0.1` | `0.0.0.0`（需显式开启） |
| 鉴权 | 启动生成的随机 token | 配对码 → 长期 token（可撤销） |
| 传输 | 明文 HTTP | **必须** HTTPS（自签 + 首次信任，或反代） |
| Origin | 严格 | 严格 + 白名单 |
| 速率限制 | 无 | 每 token 每分钟 600 次 |

共享模式在 M4 才启用，但协议层现在就按这个设计（不要写死 `127.0.0.1`）。

---

## 8. 待决问题

1. 是否需要 GraphQL 或 tRPC 来替代手写 REST？（结论倾向：不需要，命令数量 < 40，手写 + Zod 更可控）
2. SSE 单流 vs 每会话一条流？单流实现简单，但未来共享宿主时一人一条流更清晰——现在按"一人一条流"设计。
3. 事件表的保留策略：是否需要"事件压缩"（把 N 条 delta 合并成一条 completed）？建议在归档时做。
4. 是否支持 gRPC（公司内部服务间）？暂不需要。
