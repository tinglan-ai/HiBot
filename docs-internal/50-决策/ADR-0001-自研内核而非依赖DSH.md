# ADR-0001 自研 Agent 内核，不把 DeepSeek Harness 作为运行时依赖

> 状态：已接受 ｜ 日期：2026-11-15 ｜ 决策者：Tech Lead

## 背景

DeepSeek 开源了 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)，它给出了一套成熟的
"主动式 Agent"领域模型：**Trigger → Eval → Decision → Ticket → Assignment → Report**，加上 Policy 授权、
Effects 持久化副作用队列、Source 插件、Session 隔离执行。这套模型是我们见过的最严谨的开源 Agent 编排设计之一。

同时，社区里已经有两条把它用起来的路线：

| 路线 | 代表 | 形态 |
| --- | --- | --- |
| A. 做 DSH 插件 | Tobs（BotHarness/DeepSeekBot）、AnyModelBot | 宿主是 DSH 桌面端，产品是插件包 |
| B. 自建宿主 | OpenMausBot、OpenBot | 自己拥有进程、UI、数据 |

HiBot 要独立分发（自己用 + 公司 400 人内网部署），必须选一条。

## 选项

### 选项 1：做成 DSH 插件（复用 `@deepseek-ai/dsh-*`）

- 优点：白拿 Session、LLM 抽象、权限预设、UI 注入点；两周能出原型。
- 缺点：
  1. **产品形态被宿主绑死**：安装方式是"在 DSH 里装插件"，用户必须先有 DSH；我们无法控制主界面骨架、启动流程、更新节奏。
  2. **版本地狱**：`package.json` 里一排 `peerDependencies: ^0.2.1-alpha.2` 的 alpha 包，宿主升级即插件失效。
     Tobs 的 README 里明确写着"支持 DSH 0.2.0-rc.2 到 0.2.x"，这就是维护成本。
  3. **公司内网分发困难**：要先把 DSH 装到 400 台机器上，再装插件，再配模型；两个东西要同时升级。
  4. 我们需要的"Bot 是联系人"的 UI 骨架与 DSH 的"会话/工作区"骨架不同构，改造宿主 UI 的成本高于自建。

### 选项 2：Fork 一个现有开源项目（OpenMausBot / OpenBot）

- 优点：起点高，UI 完整。
- 缺点：
  1. OpenMausBot 是 Apache-2.0 但 `enterprise/` 目录另有许可，且其核心是"驱动本地 claude/codex/grok CLI"——
     我们没有这些订阅，也不该让产品依赖第三方 CLI 的存在。
  2. OpenBot 的核心价值（CopilotKit Intelligence）是**另外授权的商业组件**，开源部分只是模板；
     等于把命门交给一家公司。
  3. Fork 意味着继承别人的全部技术债（Electron 老版本、状态管理混乱、测试缺失），
     而"改成我们想要的样子"的成本通常高于重写。

### 选项 3：自研内核，借鉴领域模型（推荐）

- 抄模型，不抄代码：把 Trigger/Ticket/Assignment/Report 简化成 Task/TaskRun/Report，把 Policy 简化成
  权限档位 + 审批判定函数。
- 自己拥有 Electron 宿主、UI、存储、RPC。
- 只把 **MCP** 作为外部工具标准（`@modelcontextprotocol/sdk`），这是真正的行业协议，不绑任何宿主。

## 决策

**采用选项 3。**

明确边界：

- ✅ 借鉴：任务状态机（含 waiting_person / waiting_approval）、结构化 Report、恢复协议、
  "只报结果不报进展"的通知纪律、Effects 式的持久化副作用队列。
- ❌ 不引入：`@deepseek-ai/dsh-*` 任何包、Source/Trigger/Eval/Mandate 的团队协作语义、
  Policy 版本化与订阅（那是"面向一个仓库的团队 Agent"才需要的）。
- ❌ 不做：DSH 插件形态。若将来 DSH 生态足够大，可以**额外**提供一个导出/桥接插件，但内核不依赖它。

## 后果

**好的**

- 安装包自包含，用户下载即用，不依赖任何第三方 CLI 或宿主。
- 升级节奏自己控制；公司内网可以只发内网源。
- 数据模型可以按"个人 + 小团队"重新设计，去掉 60% 用不上的概念
  （SuperAgent 的 `007-architecture.md` 里光 Engine 方法就有 30 多个，大部分是团队协作语义）。

**坏的**

- 要自己实现 Session、LLM 适配、权限、UI 全套。这是 3-4 个月的工作量，不是 2 周。
- 失去了 DSH 生态的现成插件（但那批插件本来也跑不到我们的宿主里）。

**需要跟进**

- 持续跟踪 SuperAgent 原型的演进，尤其是它的恢复协议与 Effects 队列设计，这些是踩过坑的结晶。
- 若要兼容 DSH 插件，需要一层"宿主适配器"，那是 V2 之后的事。

## 验证方式

- M1 结束时，能在**一台干净 Windows 机器**上：下载安装包 → 输入 API Key → 发一条消息 → 收到流式回复 → 触发一次文件写入审批 → 批准后完成。全程不装 Node、不装任何 CLI。
