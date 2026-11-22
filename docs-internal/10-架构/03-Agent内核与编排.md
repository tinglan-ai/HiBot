# 03-Agent 内核与编排

> 状态：草案 v0.1 ｜ 最后更新：2026-11-15 ｜ 负责人：Agent 内核架构师

本文定义 HiBot 的 Agent 运行时：一次对话怎么跑、一个任务怎么被授权和推进、多个 Bot 怎么协作、上下文和记忆怎么管、崩了怎么恢复。
**所有结论都对应一个实现位置或一条被否决的替代方案**，不写"我们计划构建"这类话。

依赖版本一律引用《[30-工程/01-技术选型总表](../30-工程/01-技术选型总表.md)》，本文不自行指定版本号。

---

## 0. 一页速览：内核的职责边界

内核只做四件事，其余交给上层或下层：

| 层 | 负责 | 不负责 | 实现位置 |
| --- | --- | --- | --- |
| **内核（本文）** | Agent 循环、Task 状态机、上下文组装与压缩、记忆读写、中断恢复、结构化汇报 | 具体工具怎么执行（见《04-工具系统与权限模型》）、具体模型怎么连（见《05-模型接入层》） | 主进程 `packages/kernel` |
| **工具层** | 权限判定、审批、沙箱、输出截断 | 决定该不该调工具（模型决定） | 主进程 `packages/tools` |
| **模型层** | 协议适配、流式解析、重试、计费 | 决定循环何时终止（内核决定） | 主进程 `packages/llm` |
| **UI 层** | 渲染结构化字段、发审批、显示状态 | 解析自由文本判断状态 | 渲染器（只读 RPC） |

**为什么内核自研、不用 LangChain/LangGraph**：见选型总表 §2。补充一条实证理由——本项目需要的"中断恢复 + 状态迁移事务 + 结构化汇报"三件事，在 LangGraph 里分别对应 checkpointer、自定义节点和额外 schema，加起来比直接写一个 400 行的循环更难定位问题。

---

## 1. Agent 循环（Agent Loop）

### 1.1 循环的六个阶段

一次 turn（轮）严格按下面六步走，顺序不可交换：

```text
[1] 组装 messages  →  [2] 调模型（流式）  →  [3] 解析 tool calls
                              ↓
[6] 判断终止  ←  [5] 回填 tool results  ←  [4] 执行工具（可并行）
```

其中：

- **第 1 步**做三件事：算 token 预算、必要时压缩、注入记忆与技能。
- **第 3 步**是"解析"，不是"执行"。解析失败（模型吐了非法 JSON）算一次工具失败，不算循环失败。
- **第 4 步**是唯一产生外部副作用的地方，也是唯一需要审批的地方。
- **第 6 步**决定继续还是结束；结束条件见 §1.3。

### 1.2 伪代码

```ts
// 一个 turn 的完整实现骨架。真实实现拆在 kernel/loop.ts / context.ts / tools.ts
async function runTurn(ctx: TurnContext): Promise<TurnResult> {
  const { agent, session, budget } = ctx;
  let step = 0;
  const maxSteps = agent.config.maxSteps ?? 32;        // 防死循环的硬上限

  while (true) {
    // ── [1] 组装 messages ────────────────────────────────────────
    const messages = await assembleMessages({
      systemPrompt: agent.systemPrompt,                  // 人设 + 技能 + 工具使用规则
      memory:        await memory.readForPrompt(agent),  // 长期记忆（Markdown 摘录）
      history:       session.history,                    // 会话历史（已压缩过的）
      toolResults:   ctx.pendingToolResults,             // 上一轮回填的结果
      budget:        budget.remainingForContext(),       // token 预算
    });
    // 预算不足 → 先压缩再重算（见 §6.3），压缩失败 → 抛 ContextOverflow

    // ── [2] 调模型（流式）────────────────────────────────────────
    const stream = llm.stream({
      model: agent.model,
      messages,
      tools: agent.tools.map(toWireSchema),             // 只送本 turn 允许的工具
      signal: ctx.abort.signal,                          // 用户插话/停止走这里
    });

    const acc = new StreamAccumulator();                 // 拼装 text / reasoning / tool_call
    for await (const ev of stream) {
      acc.push(ev);
      ctx.emit(ev);                                      // 直通 UI，UI 只认结构化事件
      if (ev.type === 'error') throw new ProviderError(ev);
      if (ev.type === 'usage') budget.charge(ev.usage);  // 边流边记账，不是等结束
    }
    const turn = acc.finish();                           // { text, reasoning, toolCalls[], usage }

    // ── [3] 解析 tool calls ─────────────────────────────────────
    const calls = parseToolCalls(turn);                  // 非法参数 → 记为失败结果，不抛
    if (calls.length === 0) {
      // 没有工具调用 = 模型给出终答
      return finishTurn({ text: turn.text, reason: 'model_stop' });
    }

    // ── [4] 执行工具（并行 + 审批 + 超时）─────────────────────────
    //     并行调用在这里：calls 中 concurrencySafe=true 的分一组 Promise.all
    const results = await executeToolCalls(calls, {
      policy:      ctx.policy,                           // 见《04-工具系统与权限模型》
      concurrency: agent.config.toolConcurrency ?? 4,    // 单 turn 工具并发上限
      onApproval:  (req) => ctx.askUser(req),            // 非阻塞，见 §7.1
      retry:       { attempts: 3, backoff: 'exp-jitter' }, // 仅对可重试错误
    });

    // ── [5] 回填 ────────────────────────────────────────────────
    session.history.push({ role: 'assistant', toolCalls: calls });
    for (const r of results) {
      session.history.push({
        role: 'tool',
        toolCallId: r.callId,
        content: truncateForContext(r.output, agent.config.toolOutputBudget), // 见 §6.2
      });
    }
    ctx.pendingToolResults = [];

    // ── [6] 终止判断 ────────────────────────────────────────────
    step++;
    if (step >= maxSteps)               return finishTurn({ reason: 'max_steps' });
    if (budget.exhausted())             return finishTurn({ reason: 'budget' });
    if (ctx.abort.signal.aborted)       return finishTurn({ reason: 'aborted' });
    if (allToolsFailedFatally(results)) return finishTurn({ reason: 'tool_fatal' });
    // 否则继续下一轮
  }
}
```

### 1.3 四个关键机制分别落在循环哪一步

这张表是本文最该被记住的部分，评审第一个问的就是它：

| 机制 | 落在哪一步 | 具体做法 | 为什么不在别处 |
| --- | --- | --- | --- |
| **多轮工具调用** | 整个 `while` 循环本身 | 每轮 [4] 执行完 [5] 回填，再回到 [1] 重新组装 | 不能把多轮塞进一次模型调用：模型无法在自己输出中途"等待"工具结果 |
| **并行工具调用** | [4] 内部 | 按工具的 `concurrencySafe` 标记分组；安全组 `Promise.all`，不安全组串行 | 放在 [3] 会失去审批插入点；放在 [5] 已经太晚（结果已定） |
| **工具失败重试** | [4] 内部，单次调用粒度 | 指数退避 + 抖动，仅对 `ETIMEDOUT / ECONNRESET / 429 / 5xx` 重试；参数错误、权限拒绝不重试 | 不在 [6]：重试是工具执行的一部分，不该让模型感知到抖动 |
| **上下文压缩** | [1] 开头 | 预算不足时触发：摘要旧历史 + 保留最近 N 轮 + 截断工具结果 | 不在 [5]：压缩要在发请求前生效才有意义；不在 [2]：模型侧看不到 token 预算 |

### 1.4 循环的三个不变量

违反任何一条都会导致难以复现的 bug，评审时按这三条卡：

1. **一次 turn 只有一个 `AbortSignal`**。用户插话、点停止、超时、应用退出全部走同一个 signal，不新增第二条取消路径。
2. **`session.history` 的每一次 push 都是成对的**：assistant(toolCalls) 后面必须跟齐对应数量的 tool 结果，缺一个都会让下一次请求被供应商拒掉。实现上用一个 `PendingToolBatch` 对象持有，回填完整才写入 history。
3. **工具结果进 history 前必须截断**，截断长度由 token 预算算出来，不是写死的字符数（见 §6.2）。

---

## 2. Task 状态机

### 2.1 为什么 Task 要有自己的状态，而不是跟随会话状态

借鉴 DeepSeek SuperAgent 的一条结论（sa-001「Rejected concepts」）：**Ticket 的状态不能跟随 Executor 的 Session 状态**，因为一个任务可能被交接、恢复、被多个执行器跑过。
HiBot 直接继承这条：Task 状态是**内核持久化的事实**，会话状态只是它的一阶投影。

### 2.2 状态图

```mermaid
stateDiagram-v2
    [*] --> queued: 用户/规则创建任务

    queued --> running: 调度器分配到并发槽
    queued --> cancelled: 用户取消

    running --> waiting_person: 模型提问且无默认答案
    running --> waiting_approval: 工具触发审批
    running --> budget_exhausted: 预算耗尽
    running --> failed: 重试后仍失败
    running --> done: 模型给出终答
    running --> cancelled: 用户停止
    running --> running: 工具调用循环（自环，step+1）

    waiting_person --> running: 用户回答（作为新输入注入）
    waiting_person --> cancelled: 用户取消
    waiting_person --> failed: 等待超时（默认 24h）

    waiting_approval --> running: 批准
    waiting_approval --> failed: 拒绝 / 审批过期（默认 1h）
    waiting_approval --> cancelled: 用户取消

    budget_exhausted --> running: 用户追加预算
    budget_exhausted --> cancelled: 用户放弃

    failed --> running: 用户手动重试（同一会话/目录）
    failed --> cancelled: 用户取消

    done --> running: 用户在任务内追问（同一上下文）
    done --> [*]
    cancelled --> [*]
```

### 2.3 状态迁移表

`guard` 是**确定性判定**，不调模型；副作用是迁移成功后必须在同一事务或紧随其后完成的写操作。

| # | from | event | guard | to | 副作用 | 事务 |
| --- | --- | --- | --- | --- | --- | --- |
| T1 | queued | dispatch | 有空闲并发槽 且 agent.enabled 且 预算未耗尽 | running | 建 Assignment 记录；占槽；写 task.started 事件 | ✅ 同一事务（槽位计数 + Assignment + 事件） |
| T2 | queued | cancel | 无 | cancelled | 释放队列位置；写 task.cancelled | ✅ |
| T3 | running | model_final | 模型返回无 tool call 且文本非空 | done | 写结果消息；释放槽；触发 report | ✅ 结果 + 槽位释放必须原子，否则槽位泄漏 |
| T4 | running | ask_question | 问题 defaultAnswer 为空（无默认答案） | waiting_person | 写 attention 记录（含 questionId）；**释放并发槽** | ✅ attention + 槽位释放 |
| T5 | running | ask_question | 问题 defaultAnswer 非空 | running | 记录问题与默认值；**不迁移、不停下**；到期按默认值续跑 | ✅ 仅写记录，不改状态 |
| T6 | running | need_approval | 权限判定返回 ask | waiting_approval | 写审批卡（含参数指纹、过期时间）；**释放并发槽** | ✅ 审批卡 + 槽位释放 |
| T7 | running | budget_hit | task.cost 超过 task.budget | budget_exhausted | 写用量记录；保留会话与目录；释放槽 | ✅ |
| T8 | running | error_final | 已重试 3 次仍失败 | failed | 写 lastError（脱敏）；释放槽 | ✅ |
| T9 | running | user_stop | 无 | cancelled | abort signal；杀后台命令；**不删文件**；写审计 | ⚠️ 分两段：先写 cancel_requested（事务），再异步杀进程（非事务） |
| T10 | waiting_person | answer | attention.status 为 pending 且未过期 | running | 把答案作为新 user 消息注入；重新占槽（**插队优先**） | ✅ 注入 + 占槽 |
| T11 | waiting_person | timeout | 超过 attention.ttl（默认 24h） | failed | 按默认值降级执行或直接失败（见 §7.2） | ✅ |
| T12 | waiting_approval | approve_once | 指纹未变 且 未过期 | running | 消费一次授权；重新占槽 | ✅ 授权消费 + 占槽 |
| T13 | waiting_approval | approve_always | 同上 | running | 写入规则（工具+参数指纹）；重新占槽 | ✅ 规则写入 + 授权消费 + 占槽 |
| T14 | waiting_approval | deny / expired | 无 | failed | 拒绝结果回填给模型前先结束任务；写审计 | ✅ |
| T15 | budget_exhausted | top_up | 用户显式追加 | running | 更新 budget；重新占槽 | ✅ |
| T16 | done | follow_up | 会话存在 且 用户有权 | running | 追加 user 消息；重新占槽 | ✅ |
| T17 | failed | retry | 失败非永久性（如密钥错误不可重试） | running | 新建 Assignment；复用同一会话/目录；注入恢复说明 | ✅ |
| T18 | 任意 | app_restart | 状态为 running | queued | 标记 interrupted；写恢复说明；不自动立即启动 | ✅ 崩溃恢复专用事务 |

**事务边界总结（这三条是硬约束）**：

1. **槽位计数与状态迁移必须同事务**。否则崩溃后会出现"槽位永久被占"或"任务显示 running 但没人跑"。这是并发上限机制能成立的前提。
2. **审批卡写入与状态迁移同事务**。先写卡再迁移会出现"卡在但任务已 running"；先迁移再写卡会出现"任务等审批但 UI 没卡"——两者都会让用户卡死。
3. **杀进程、发网络请求、写文件这类不可回滚的操作，一律不在事务内**。做法：事务内写"意图"（cancel_requested），事务提交后再执行，执行结果异步回写。这条照抄 SuperAgent 的 stored work 模式（sa-003「Stored work」）。

---

## 3. 三种运行形态：单 Bot 对话 / 后台任务 / 定时规则

三者共用同一个 Agent 循环，差别**全在入口、权限和生命周期**上。把差异收敛到一张表，避免实现时复制三份循环。

| 维度 | 单 Bot 对话 | 后台任务（Task） | 定时规则（Routine） |
| --- | --- | --- | --- |
| **谁创建** | 用户直接发消息 | 用户显式说"后台做"，或聊天 Bot 判断耗时超过 30s 后自建并告知 | 用户用一句话 + 时间表创建；也可先建为"观察"模式 |
| **跑在哪** | 该 Bot 的主会话（Orchestrator Session） | 独立会话 worker-任务ID + 独立目录 tasks/名字-编号/ | 每次运行开一个临时会话；运行完即释放 |
| **能写什么** | 受 Bot 权限档位约束（见 04 文档三档） | 继承**建任务那一刻**的档位（只收紧，不放大） | 观察模式：只读；执行模式：最多写自己工作区 |
| **能不能主动发消息** | 能（回复） | 能（结果/提问/审批进"需要你"） | 观察模式：从不发；执行模式：按"不打扰"规矩发 |
| **预算** | 按会话累计，超了提醒不中断 | 默认 $1.00/次运行；超了转 budget_exhausted，问用户 | 默认 $0.10/次运行；超了本次失败并记录 |
| **超时** | 无硬超时（用户在场） | 单次运行最长 4h（等用户回答的时间不计） | 单次最长 15min |
| **并发** | 每 Bot 1 个前台 turn（新消息插队） | 每 Bot 2 个 / 全局 4 个（见 §4.4） | 与其他任务共用槽位；规则触发优先级低于用户消息 |
| **崩溃后** | 会话保留，下次打开继续 | 自动恢复，注入恢复说明 | 记录"跳过：电脑没开"，不补跑积压 |
| **终止后** | 可继续追问 | 可继续追问（同上下文同目录） | 结束即释放，下次运行新开 |

**为什么后台任务要独立目录**：任务的产物（下载的文件、生成的报告、git worktree）不能污染 Bot 的工作区；用户要能"打开任务文件夹"直接看。代价是磁盘占用，用 30 天未访问自动清理对冲（参照 AnyModelBot 的保留策略）。

---

## 4. 多 Bot 协作

### 4.1 @ 提及路由

群聊里一条消息可能 @ 多个 Bot。路由规则按优先级自上而下，第一条命中即返回：

| 优先级 | 条件 | 路由结果 |
| --- | --- | --- |
| 1 | 消息含 @指定Bot 且该 Bot 在本群 | 仅该 Bot 被唤醒 |
| 2 | 消息含 @all 或 @团队 | 群里所有 Bot 都被唤醒，**并行**处理（最多 3 只同时开口，见 §4.2） |
| 3 | 用户在该 Bot 的私聊里发消息 | 仅该 Bot |
| 4 | 消息是某任务/某 Bot 消息的"引用回复" | 回到产生该消息的 Bot 与任务 |
| 5 | 消息是群内普通发言且 Bot 的群策略为"全部消息" | 该 Bot 进入候选，由准入判定决定是否响应 |
| 6 | 其他 | 不唤醒任何 Bot，只落库 |

**关键点：路由是确定性的字符串/ID 匹配，不调模型。** 调模型做路由会让延迟 +300ms 且不可测；只有第 5 类（"这条群消息值不值得回应"）才用便宜模型判断，且失败时默认不回应。

### 4.2 群聊发言顺序：并行（上限 3）

多个 Bot 被唤醒时**并行执行，最多 3 只同时开口**。串行会让 N 个参与者的总耗时≈N 倍；
上限 3 是"用户读得过来"与"模型网关撑得住"的交点。实现见 `packages/host/src/app.ts` 的 `runInPool`。

```text
1. 按参与者顺序（主 Bot 先）生成 responder 队列
2. 并发池最多 3 个 worker；每个 Bot 开始前发 agent.typing true，结束（成功/失败/中断）在 finally 发 false
3. 每只 Bot 的模型上下文只取 seq <= 本轮用户消息的消息：绝不含本轮其他 Bot 正在生成的半截回复
4. 每只完成立刻把 id 写进 turn_plans.completed_ids；全部完成 plan=done
5. 用户点停止：共享 AbortController，所有在跑的收到 signal 收尾，未开始的跳过；plan=failed，重启不补跑
6. 任一参与者失败/被跳过：plan=failed 并留日志；不无限重试，也不把部分成功当成全部成功
```

**上下文隔离**：`runAssistantTurn` 接 `historyBeforeSeq`，历史查询是 `seq <= ?`。消息 seq 单调，
用户消息的 seq 是本轮所有参与者共同的"过去"边界；并行时先开跑的那只写进库的半截回复不会被后开跑的那只读到。

**重启后续跑**：群聊发出消息时先在 `turn_plans` 落一行（session、user_message、responder_ids、completed_ids）。
启动时扫 `status='running'` 的计划，对"未完成且仍存在、网关可解析"的参与者复用同一个 `runAssistantTurn` 补跑；
已完成的人绝不重跑（可用模型请求计数断言）。会话已删/归档、Bot 已归档 → 标 failed，不假装成功。
恢复也走同一个并发池（上限 3），事件与普通回合一致（typing / message.created / delta / completed）。

**审批**：并发请求各自独立。`approvals.agent_id` 记录发起 Bot，`turn_journal` 每条审批一行
（`approval_id` 唯一），多条审批与断点并存不互相覆盖；前端本来就支持同时显示多条卡片。

上限：一次群聊最多 12 个参与者（协议约束，见 `packages/protocol/src/commands.ts`），推荐 ≤6。

**群回复策略（2026-11-22 落地）**：`sessions.reply_policy` 每群可选 `all`（默认，全员依次回）/ `primary`（只有主 Bot 回）。发消息与内联重试共用 `chooseResponders`：**@ 点名永远优先**，没点名才看策略；`primary` 只是收窄人数，不会被系统提示说成"用户点名了"。

**Bot→Bot 委派（US-036，2026-11-22 落地）**：一只 Bot 在回复**第一行开头**写 `@同事名`，宿主解析后为被委派者再开一波普通助手回合（自己的网关/模型/权限/审批）。`runReplies` 按波次执行：第一波完成后才解析委派；每波 `historyUpToSeq` 取该波开始前的最大 seq，所以被委派者看得到交办它的那条回复、看不到同波半截输出。单轮最多 **2 次**（`turn_plans.delegation_depth > 0` 计数，重启仍准）；委派来源落在 `turn_plans`，`resumeTurnPlan` 用 `delegation_source_seq` 截上下文，补出的消息仍带「由 X 委派」标记。

### 4.3 子 Agent 委派（spawn）协议

委派不是"开个新对话"，是**一个有边界的资源租约**。协议定义如下：

```text
父 Bot 调用 spawn_subagent 工具
  ├─ 参数：{ role, goal, contextRefs[], budgetUsd, timeoutMs, canWrite }
  ├─ 内核检查：depth < 2（最多两层）；父 Bot 剩余预算 ≥ 子预算；全局并发槽可用
  ├─ 创建：子会话 + 子目录 tasks/sub-编号/，权限 = 父权限 ∩ canWrite（只能收紧）
  ├─ 返回：{ subagentId, status: 'spawned' }   ← 立即返回，父 Bot 不阻塞
  ├─ 子跑完：写结构化报告 → 投递到父 Bot 的待处理队列
  ├─ 父收到：作为一条 tool_result 或 user 消息进入下一轮
  └─ 回收：子结束/超时/父被取消 → 杀子进程树、释放槽、保留目录 24h 供排查
```

**回收的三个硬规则**（照抄 SuperAgent 的失败教训）：

1. **父被取消，子必被取消**，且是级联的（孙也取消）。用 AbortController 树实现，不用引用计数。
2. **子不能给自己续命**。子申请超时延长必须回到父，父再向内核申请，防止无限递归。
3. **子不能提升权限**。子拿到的权限是父权限的子集，父即使在委派后提权，子也不受影响（快照语义）。

### 4.4 并发上限与调度

**建议默认值：每 Bot 2 个后台任务、全局 4 个后台任务、每 Bot 1 个前台 turn、子 Agent 计入父 Bot 的配额。**

依据（不是拍脑袋）：

| 数值 | 依据 |
| --- | --- |
| 每 Bot 2 | 个人使用场景下，一个人同时真正在等的任务很少超过 2 个；3 个以上时用户注意力反而成为瓶颈。AnyModelBot 同样取 2。 |
| 全局 4 | 桌面端单机，瓶颈是**模型 API 并发限流**而非 CPU。主流供应商个人档常见并发在个位数 RPM 级别，4 个并发任务 × 每任务多轮请求已经会打满；再高只会把限流错误变成用户可见的失败。 |
| 前台 1 | 前台 turn 必须"随时可插话"，多个前台 turn 会让用户搞不清在跟谁说话。 |
| 子 Agent 计入父配额 | 否则一个 Bot 可以靠 spawn 无限占用全局槽，把并发上限架空。 |
| 全局上限可配 | 给公司内部署留出口：有企业级 API 配额时可调到 8。 |

**调度策略：前台优先 + 插队 + 不抢占。**

```text
新前台消息       → 立即运行（若已有前台 turn 在跑，插入到它的下一个 step 之间）
用户回答任务提问 → 该任务插到队列最前（它已经在等，延迟最刺眼）
规则触发         → 队尾；槽位不足时跳过本次并在运行记录里写"跳过：无空槽"
新任务           → 队尾
```

不抢占：不因为来了个高优先级任务就中断正在跑的任务。原因是一次中断要付出"半成品状态 + 恢复说明"的代价，实测比排队更慢。

---

## 5. 记忆系统

### 5.1 三层结构

| 层 | 载体 | 容量 | 生命周期 | 谁写 | 用户可见 |
| --- | --- | --- | --- | --- | --- |
| **工作记忆** | 当前 turn 的 messages 数组 | 受上下文窗口约束 | 一次 turn | 内核 | 是（对话记录） |
| **短期记忆** | 会话摘要 session.summary | ≤ 2000 token | 一次会话 | 内核在压缩时写 | 是（可展开） |
| **长期记忆** | agents/机器人ID/memory/*.md + Git 仓库 | 无硬上限（每文件 ≤ 8k token 注入） | 永久 | Bot 通过 memory_write 工具；用户直接编辑 | 是（可审阅、可回滚） |

**为什么长期记忆用 Markdown 文件而不是向量库**：

1. 用户要能**读**、能**改**、能 diff。向量库里的记忆用户看不见，出错了无法纠正。
2. 400 人公司内部署时，记忆的可审计性比召回率更重要。
3. 向量检索在"个人助手"规模（几百条记忆）上不如"全量注入 + 结构化索引"准确。
4. 代价：超过约 200 条记忆后必须分文件 + 按主题索引注入，见 §5.2。

### 5.2 记忆文件组织

```text
agents/机器人ID/memory/          ← 一个 Git 仓库（git init 于 Bot 创建时）
├── MEMORY.md                    核心记忆，每次必注入（≤ 2000 token）
├── SOUL.md                      人设与边界，Bot 创建时生成，用户可改（≤ 1500 token）
├── people/某人.md               关于某个人的事实（用户、同事、客户）
├── projects/某项目.md           关于某个项目/长期事项
└── lessons/某教训.md            踩过的坑与纠正（"用户说过不要用 emoji"）
```

注入策略：SOUL.md 与 MEMORY.md 每次全量注入；people/ 与 projects/ 按当前消息做**关键词匹配**（文件头有 tags 字段）最多注入 3 个；lessons/ 只在命中 tags 时注入 1 个。

### 5.3 写入时机

| 时机 | 写什么 | 谁触发 |
| --- | --- | --- |
| turn 结束且 report.status 为 done 或 ready | Bot 主动调用 memory_write 写下的条目 | 模型（在 turn 内调用工具） |
| 用户显式说"记住…" | 强制写，且**跳过去重直接落盘** | 内核识别（正则 + 模型确认） |
| 用户纠正 Bot（"不对，应该是…"） | 写 lessons/ | 内核在下一轮提示模型调用 memory_write |
| 会话压缩时 | 把摘要里"值得长期记住"的部分写 MEMORY.md | 内核（用便宜模型抽取） |

**禁止在 turn 中途自动写记忆**：中途写会让"失败的任务"留下错误记忆。只在 turn 成功收尾时写。

### 5.4 去重与冲突消解

```text
新条目 new
  ├─ 1. 归一化：去空白、去标点、转小写，算 simhash
  ├─ 2. 与同文件现有条目算相似度
  │     ├─ sim ≥ 0.92 → 视为重复：更新 existing.updatedAt，不新增
  │     ├─ 0.75 ≤ sim < 0.92 → 视为潜在冲突：走 3
  │     └─ sim < 0.75 → 新增
  └─ 3. 冲突消解（按优先级）
        a. 用户显式写入 > 模型写入
        b. 新 > 旧（同一来源）
        c. 仍冲突 → 两条都保留，各自打 [冲突] 标记，并在下次注入时把两条一起给模型，让模型判断
           + 在"记忆审阅"面板高亮，等用户拍板
```

**为什么不做自动"删除旧的"**：记忆冲突往往是"情况变了"而非"之前写错了"，自动删会丢失时间维度。保留 + 标记的代价是注入 token 略多，收益是可回溯。

### 5.5 Git 记忆仓库：Tobs 方案的代价评估

Tobs / DeepSeekBot 的做法：每个 Bot 一个 Git 仓库，记忆就是工作树文件，提交即记忆版本，用户可在 UI 里看 diff、回滚。

| 维度 | 评估 |
| --- | --- |
| **收益** | ① 天然的回滚与审计（谁在什么时候改了什么）② 用户可以用熟悉的方式编辑（VS Code）③ 跨设备同步只需 git push ④ 冲突由 Git 处理，不用自研 |
| **实现成本** | 低。调用系统 git 子进程即可，不引入依赖（Windows 上随 Git for Windows 分发，需在安装器里检测） |
| **性能成本** | 中。每次写记忆是一次 commit + fsync；1000 个文件规模下单次 commit 约 30-80ms，可接受。但**不能每轮都 commit**——按 turn 边界批量提交 |
| **复杂度成本** | 中高。需要处理：并发写冲突、.git 目录越权访问、符号链接逃逸、仓库损坏后的修复。DeepSeekBot 为此写了 ADR-0097/0068 等多个补丁 |
| **用户理解成本** | 中。"记忆是一个 Git 仓库"对工程师友好，对普通员工不友好 → UI 必须做成"记忆列表 + 版本历史"，不暴露 commit hash |
| **HiBot 的选择** | **采用，但降级**：MVP 只做"每次 turn 结束后自动 commit + 只读历史 + 一键回滚到某个 commit"；不做分支、不做远端同步、不做手工合并。用户手工编辑走"另存为新 commit"而不是 rebase。等公司内部署需要多设备时再开远端同步（见《40-规划》） |

**明确不做**：不把 .git 暴露给 Bot 的通用文件工具（read_file / write_file 对 memory/.git/ 一律拒绝），否则模型一次误操作就能毁掉历史。

---

## 6. 上下文管理

### 6.1 Token 预算分配

以 128k 上下文窗口为基准（主流模型的中位数；200k 模型按比例放大）。**预算是比例制，不是绝对值**，否则换模型就得重调。

| 区段 | 占比 | 128k 时约 | 说明 | 超限时 |
| --- | --- | --- | --- | --- |
| 系统提示（人设+技能+工具规则） | 8% | 10k | 固定开销，工具 schema 也算这里 | 截断技能描述，工具 schema 不截 |
| 长期记忆 | 6% | 8k | SOUL.md + MEMORY.md + 命中文件 | 按命中优先级砍到 1 个文件 |
| 会话历史 | 45% | 58k | 含被压缩后的摘要 | 触发压缩（§6.3） |
| 工具结果 | 25% | 32k | 最近 N 轮的工具输出 | 单条截断 + 老的丢弃 |
| 预留输出 | 16% | 20k | 模型要写的东西 | **不可压缩**，低于此值必须压缩历史 |

**硬规则**：预留输出低于 8k token 时，无论历史多短都要压缩。否则模型会在写到一半时被截断，产生半截 JSON（工具调用的经典故障）。

### 6.2 工具结果截断

```ts
function truncateForContext(output: string, budget: TokenBudget): string {
  const maxTokens = budget.perToolResult;         // 默认 2000 token
  if (estimateTokens(output) <= maxTokens) return output;

  // 策略：头 40% + 尾 40% + 中间标记。头尾保留是因为报错信息和结果通常在两端
  const head = sliceTokens(output, 0, maxTokens * 0.4);
  const tail = sliceTokens(output, -maxTokens * 0.4);
  const artifactId = saveArtifact(output);        // 完整内容落 blobs/，内容寻址
  return head
    + "\n\n…[已截断，完整内容见 artifact:" + artifactId + "]…\n\n"
    + tail;
}
```

**关键设计：截断不丢数据**。完整输出存进 blobs/，给模型一个 artifact 引用；模型需要细节时可以调 read_artifact 工具分段读。这样既不炸上下文，又不丢信息。

### 6.3 压缩策略

触发条件：历史 token 超过 45%，或预留输出低于 8k。

```text
压缩三件套，按顺序：
1. 工具结果截断（最便宜，先做）
   → 把 5 轮以前的工具结果从 2000 token 压到 300 token（只留结论行）
2. 保留最近 N 轮（默认 N=6，即 3 个 user/assistant 对）
   → N 轮以内原样保留，一字不改（用户在看着最近的对话）
3. 摘要更早的历史
   → 用便宜模型（见《05-模型接入层》§6）把更早的历史压成 ≤ 1500 token 摘要
   → 摘要必须保留：用户的原始诉求、已做的决定、已创建的文件路径、未完成的事项
   → 摘要格式固定（见下），不要自由文本，否则下一轮无法可靠引用
```

摘要的固定格式（**这是可解析的结构，不是散文**）：

```markdown
## 会话摘要（自动生成，截至第 N 轮）
**用户目标**：一句话
**已决定**：
- 决定 1
**已产出**：文件路径列表
**未完成**：待办列表
**约束**：用户说过的"不要做 X"之类
```

### 6.4 "压缩后信息丢失"的兜底

压缩必然丢信息。四道兜底，按代价从低到高：

| 兜底 | 做法 | 触发条件 |
| --- | --- | --- |
| ① 原文永不删除 | 压缩只改"注入给模型的视图"，session.messages 全量保留在 SQLite；UI 可展开"原始记录" | 永远 |
| ② 引用可回溯 | 摘要里出现的文件路径、artifact 引用保持有效，模型可主动去读 | 永远 |
| ③ 摘要自检 | 压缩后用同一便宜模型做一次自检："如果只能保留 3 条信息，是不是这几条？"不一致则重压一次（最多 1 次） | 每次压缩 |
| ④ 用户可干预 | 会话里提供"钉住这段"按钮，被钉住的消息永不进摘要 | 用户操作 |

第 ③ 条的成本是一次额外的小模型调用（约 $0.0005），换压缩质量；值得。

---

## 7. 中断与恢复

### 7.1 用户中途插话

用户在 Bot 正在跑时发消息，有三种语义，必须由 UI 显式区分（不能靠模型猜）：

| 语义 | UI 入口 | 内核行为 |
| --- | --- | --- |
| **插话（steer）** | 默认：直接在输入框发 | 消息进入 pendingInput 队列；当前 step 结束后（不是 turn 结束后）注入为新的 user 消息，模型在下一步看到 |
| **停止（stop）** | 停止按钮 / Esc | abort signal 触发；杀后台命令；turn 以 aborted 结束；**已产出的内容保留** |
| **打断重来（restart）** | 长按停止 / 菜单 | 停止 + 丢弃本 turn 未提交的 history 变更；回到 turn 开始前的状态 |

**插话为什么在 step 边界而不是立即**：立即打断会让模型正在生成的 tool call 变成半截 JSON，回填时必然报错。step 边界是唯一安全点。

### 7.2 应用崩溃/退出后的恢复协议

参照 SuperAgent 的 interrupted assignment 与 AnyModelBot 的 journal.md，HiBot 采用**两者结合但简化**的方案：

```text
启动时：
1. 扫 tasks 表，找 status = running 的记录 → 标记为 interrupted
2. 对每个 interrupted 任务：
   a. 读 tasks/目录/.task/journal.md（见下）
   b. 读该任务的 Assignment 记录，确定"上一次已完成到哪一步"
   c. 生成恢复说明，注入会话：
      「上次运行在 <时间> 被中断。已确认完成：<从 journal 读到的>。
        中断时正在执行：<最后一条 journal 条目>。
        请先检查 <目录/git 状态/外部系统> 再决定是否重做，不要重复已完成的对外操作。」
   d. 状态置 queued，等槽位
3. 恢复顺序：按任务创建时间从旧到新（老的先恢复，避免用户等最久）
```

journal.md 的写入规则（**这是恢复协议的可靠性来源**）：

| 何时写 | 写什么 | 为什么 |
| --- | --- | --- |
| 执行有外部副作用的工具**之前** | 即将执行: 工具名 + 关键参数 | 崩溃后知道"可能已经做了" |
| 执行**之后** | 完成: 工具名 + 结果摘要 | 崩溃后知道"确定做了" |
| turn 结束 | 本轮结束: 状态 | 定位恢复起点 |

只有"之前 + 之后"成对存在，才能区分"确定做了"和"可能做了"。恢复说明里必须体现这个区别。

**HiBot 相对 AnyModelBot 的简化**：不做"消息送达的 exactly-once"，因为桌面端没有微信那种 24 小时窗口约束，重复发一条消息的代价远小于实现去重的复杂度。**明确记录这个取舍**：如果后续接钉钉/微信渠道，必须补上出站幂等（见待决问题 3）。

### 7.3 停止与恢复的边界（明确不做什么）

- **不自动重试用户主动停止的任务**。用户停就是停。
- **不在恢复时重新跑已完成的工具**。恢复说明只是"告知模型"，是否重做由模型判断 + 用户可纠正。
- **不保留被取消任务的进程**。杀干净，包括孙进程（Job Object / 进程组）。

> **当前实现落在哪、别拿本节当代码说明书**：桌面端已经落地的是两张表 + 一个模块——
> `turn_journal`（**审批断点**：等审批那一刻的完整现场）与 `turn_plans`（**群聊回合计划**：这一轮该由谁回、已经回完谁），
> 恢复逻辑在 `packages/host/src/recovery.ts`（`recoverApprovedCheckpoints` / `recoverTurnPlans` / `resumeBlocker` / `resumeApproval`）。
> **同会话串行、`busy` 分支的真正语义、启动扫描返回什么、启动日志那一行长什么样，
> 都以《[06-RPC协议与API契约](./06-RPC协议与API契约.md)》§4.3 为准**（那里也记着一条仍未修的语义缺口）。
> 本节 7.2 描述的是**目标态协议**（任务目录里的 `journal.md`），与上面这套不是同一套机制——不要照本节去改 `recovery.ts`。

---

## 8. 结构化汇报协议

### 8.1 为什么必须结构化

借鉴 SuperAgent 的一条明确结论（sa-001「Rejected concepts」）：**不能从报告的自由文本里推断"在等人"**。原因很实在——"我在等你确认"和"我建议你确认一下（但我继续做）"在自然语言里长得几乎一样，但状态迁移完全不同。

HiBot 的规则：**UI 的状态、按钮、"需要你"列表，全部只读结构化字段；自由文本只用于展示。**

### 8.2 task_report 工具的 Zod schema

```ts
import { z } from 'zod';   // 版本见选型总表

/** 任务状态。与 §2 的 Task 状态机一一对应，不允许出现表外值 */
export const TaskReportStatus = z.enum([
  'progress',       // 有进展，但没结束（默认不推送给用户）
  'waiting',        // 我在等外部事件（如后台命令），不是等人
  'question',       // 我在等人回答（必须带 question）
  'ready',          // 做完了，可以验收
  'blocked',        // 卡住了，需要人介入才能继续
  'failed',         // 做不成（已重试过）
  'skipped',        // 判断后决定不做（如群聊中保持沉默）
]);

export const Attachment = z.object({
  kind: z.enum(['file', 'image', 'link', 'artifact']),
  path: z.string().optional(),      // kind 为 file/image/artifact 时必填，相对任务目录
  url: z.string().url().optional(), // kind 为 link 时必填
  title: z.string().max(200).optional(),
  bytes: z.number().int().nonnegative().optional(),
}).refine(
  (a) => (a.kind === 'link' ? !!a.url : !!a.path),
  { message: 'link 需要 url，其余需要 path' }
);

export const TaskReport = z.object({
  /** 状态。驱动 §2 状态机迁移，见 §8.3 映射表 */
  status: TaskReportStatus,

  /** 给用户看的一句话。≤ 300 字。禁止放内部 ID、堆栈、token 数 */
  summary: z.string().min(1).max(300),

  /** 只在 status 为 question 时出现；一次最多一个（防止一次抛 5 个问题） */
  question: z.object({
    text: z.string().min(1).max(500),
    /** 有默认答案 = 不阻塞，到期按默认做并在结果里说明 */
    defaultAnswer: z.string().max(500).nullable(),
    /** 默认答案的等待时长；无默认答案时是超时失败时长 */
    ttlSeconds: z.number().int().positive().max(86400).default(3600),
    /** 选项，UI 渲染成按钮 */
    options: z.array(z.object({
      id: z.string(),
      label: z.string().max(60),
      isDefault: z.boolean().default(false),
    })).max(5).default([]),
  }).nullable().default(null),

  /** 产物。UI 直接渲染成文件卡/图片/链接 */
  attachments: z.array(Attachment).max(20).default([]),

  /** 是否需要审批。非空时内核转 waiting_approval（通常由工具层直接触发，见 04 文档） */
  needsApproval: z.object({
    toolName: z.string(),
    /** 人类可读的操作描述，如 "rm -rf build/" */
    description: z.string().max(500),
    /** 参数指纹，用于"记住这个决定" */
    fingerprint: z.string(),
  }).nullable().default(null),

  /** 本次运行的估算花费（美元）。UI 显示"约 $0.08" */
  costUsd: z.number().nonnegative().optional(),

  /** 自评置信度。低于 0.5 时 UI 在结果上打"待核实"标记 */
  confidence: z.number().min(0).max(1).optional(),
}).superRefine((r, ctx) => {
  if (r.status === 'question' && !r.question) {
    ctx.addIssue({ code: 'custom', message: 'status 为 question 时必须提供 question' });
  }
  if (r.status !== 'question' && r.question) {
    ctx.addIssue({ code: 'custom', message: '非 question 状态不得携带 question' });
  }
});
```

### 8.3 report 到状态机的迁移映射

| report.status | question | 迁移 | UI 表现 |
| --- | --- | --- | --- |
| progress | — | 不迁移 | 折叠在"处理过程"里，不推送 |
| waiting | — | 不迁移（释放槽位但保持 running 语义） | "等待中"，可展开看在等什么 |
| question | 有 defaultAnswer | 不迁移（继续跑） | "有个问题等你回答（不回复就按 X 做）" |
| question | 无 defaultAnswer | running → waiting_person | 进"需要你"，红色 |
| ready | — | running → done | 结果消息 + 产物卡片 |
| blocked | — | running → waiting_person | 进"需要你"，附阻塞原因 |
| failed | — | running → failed | 进"需要你"，附失败原因 + 重试按钮 |
| skipped | — | running → done（静默） | 不显示，只在运行记录里留一行 |

### 8.4 UI 只读结构化字段的强制措施

光靠约定不够，要有机制：

1. **RPC 层校验**：task_report 的参数在写入数据库前用 TaskReport.parse() 校验，失败即拒绝该次汇报，并让模型重报一次（第二次失败则任务 failed）。
2. **UI 层不解析文本**：所有状态徽章、按钮、分组都从 tasks.status / reports.status 读；代码评审规则——渲染器里出现对 summary 做"等/完成/失败"正则匹配的一律打回。
3. **测试**：一条单测，喂入 20 条精心构造的"文本说完成但 status 为 progress"的汇报，断言 UI 显示"进行中"而不是"已完成"。

---

## 待决问题

1. **子 Agent 的目录隔离粒度**：现在方案是 tasks/sub-编号/，与父任务目录平级。若子 Agent 需要读父任务已下载的文件，要么共享目录（隔离变弱），要么复制（浪费磁盘）。需要定：子是否默认继承父目录的只读挂载？
2. **压缩触发点由谁决定**：本文写"历史超过 45% 触发"，但不同模型窗口差异大（32k 的本地模型 vs 200k 的旗舰）。是按模型动态算比例，还是按绝对 token 数？需要拍板。
3. **出站消息幂等**：桌面端暂不做 exactly-once。但公司内部署必然要接钉钉，钉钉机器人有频率限制和消息去重需求。要不要在 MVP 就引入 outbox 表（代价：+1 张表、+1 套状态机）？
4. **记忆 Git 仓库的提交粒度**：本文定"turn 结束批量提交"。若一个 turn 内改了 5 个记忆文件，是一次 commit 还是 5 次？一次 commit 回滚粒度粗，5 次则 commit 噪音大。需要定。
5. **群聊 @all 的沉默判定**：第 5 类路由要调便宜模型判断"值不值得回应"。这个判断失败时默认沉默（本文的选择），但会不会导致 Bot"该说话时装死"？需要真实群聊数据验证。
6. **waiting 状态是否该释放并发槽**：本文写"释放槽位但保持 running 语义"。如果释放，任务可能被饿死（永远排不上）；如果不释放，等后台命令的任务会占着全局 4 个槽。需要定超时后强制释放的阈值。
7. **journal.md 与 Git 记忆仓库的关系**：journal 在任务目录，记忆仓库在 Bot 目录。恢复时模型要读两处。是否把 journal 也纳入 Git（可获得历史），代价是任务目录体积膨胀？
