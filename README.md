<div align="center">

# HiBot

**一个跑在你自己电脑上的 AI 同事团队。**

每个 Bot 有名字、有人格、有头像、有记忆、有自己的工作目录和权限。
你交代一件事，它在后台做完；需要你拍板时，才来找你。

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Electron](https://img.shields.io/badge/Electron-45-2B2E3A?logo=electron&logoColor=9FEAF9)](https://www.electronjs.org)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)]()

</div>

---

## 这是什么

不是又一个聊天框。是一**队** Bot。

- **每个 Bot 是一个"同事"**：有自己的名字、人格、头像、记忆、工作目录和权限档位。
- **像用聊天软件一样用它**：私聊、拉群、@ 某个 Bot、派活给它。
- **它在后台干活**：交代一句"调研这三家竞品的定价"，它开一个任务去做，你可以继续聊别的，做完把结果发回来。
- **需要你时才找你**：越界操作弹审批卡片，需要你拍板的问题进「需要你」，其余时间不打扰。
- **它真的能动手**：读写文件、跑命令、上网查、操作浏览器，**还能操作你的桌面**（分三档权限，默认只读）。
- **它记得你**：长期记忆存在本地 Markdown 文件里，你能直接看、直接改、能回滚。

数据、密钥、会话、文件**全部在你自己的电脑上**。没有云端账号，没有订阅费，模型用你自己的 Key。

---

## 核心能力

### 🤖 建一个 Bot，只要 60 秒

三条路径，任选：

| 路径 | 适合谁 |
| --- | --- |
| **从模板创建** | 大多数人。内置 8 个成品同事（助理/数据/文案/调研/客服/设计/财务/技术），点一下就能用 |
| **从零创建** | 3 步向导：叫什么 → 长什么样 → 有多大权限 |
| **复制现有** | 同一套人格，换模型或换权限 |

创建完立刻能聊，Bot 会用自己的语气说第一句话，并给三个建议。

**头像**：12 个预设里选一个，或者上传你自己的图片（自动圆形裁剪）。
**人格**：三种改法——说一句话让它自己改（"你应该更简洁一点"）、填 4 个文本框、或者直接编辑 Markdown。

### 💬 对话

- 流式输出，逐字出现，随时可停
- 引用任意消息继续问
- 长对话自动压缩，保留交接摘要
- 本地全文搜索历史（不调用模型，不花钱）
- 折叠的"执行步骤"：读了哪个文件、跑了哪条命令、输出是什么

### ⏳ 后台任务

说一句"后台做"，或者它自己判断这件事要跑一阵。

- 每个任务有自己的会话和文件夹
- 聊天永远不等任务，你可以继续问别的
- 任务做完把结果发回原来的对话，引用它就能接着问
- 崩溃或重启后能恢复，并告诉你"上一步可能没做完"
- 有预算上限，快用完时问你

### 🙋 审批

任何越界操作都会停下来问你。

- 卡片上显示**确切的命令或路径**，不是"某个操作"
- 三档授权：仅此一次 / 本任务内 / 永久
- 窗口不在前台时弹系统通知，同一件事只弹一次
- 权限分三档：**只读** / **工作区**（默认）/ **完全**

### 🖥️ 操作你的电脑（Computer Use）

分三档，按风险逐级开放：

| 档 | 能力 | 默认 |
| --- | --- | --- |
| **看** | 截屏、读屏幕上的控件名（UI Automation） | ✅ 开 |
| **点** | 鼠标点击、键盘输入 | ⚠️ 首次授权，每次审批 |
| **控** | 快捷键、拖拽、多窗口切换 | ❌ 默认关，需二次确认 |

执行前会在屏幕上高亮"将要点击的位置"，300ms 后才真正点击。
检测到密码管理器、银行 App、UAC 弹窗时直接拒绝。
随时可按 `Ctrl+Shift+Esc` 立即停止。

> Windows / macOS / Linux X11 支持；**Linux Wayland 不支持**（平台限制，无法模拟输入）。

### 🎨 生图，说一句话就行

不需要"切到生图模式"、不需要选尺寸、不需要选模型。

> "帮我画一只戴帽子的猫"
> "换成水彩风"
> "做成 16:9 的横版"

尺寸和模型从你的话里推断。图片直接出现在对话里，下面有"重画 / 改风格 / 换比例"三个快捷按钮。

成本超过阈值时会先问一句（日常单张不会触发），视频一律先问。

### 🧠 记忆与检索

- 每个 Bot 的长期记忆是本地 Markdown 文件，**你能直接打开看、直接改**
- 每次修改留一个版本快照，保留 30 天，可回滚
- 混合检索：关键词（FTS5）+ 语义（本地 bge-m3 embedding），RRF 融合
- **embedding 完全本地跑**，不上传任何内容

### 🪟 多窗口与分屏

- 开多个窗口，每个显示不同会话
- 一个窗口内分屏，同时盯两个 Bot
- 同一会话只能有一个"主窗口"，避免两条流打架
- 窗口位置、大小、打开的会话在重启后恢复

---

## 支持哪些模型

**任何 OpenAI 兼容端点都能接**，包括：

- 官方 API：OpenAI、Anthropic、Google Gemini、DeepSeek、Moonshot Kimi、智谱 GLM、通义 Qwen、MiniMax、xAI
- 聚合网关：OpenRouter、OneAPI、New API 等
- 本地：Ollama、llama.cpp、LM Studio
- 你自己的自建网关

配置结构：

```yaml
providers:
  - id: main
    type: openai-compatible
    baseURL: https://your-gateway.example.com/v1
    apiKey: sk-...
    models: [deepseek-v4-pro, kimi-k3.1-pro, glm-5.3]
```

**不同供应商可以各配一个 Provider**，每个 Bot 选自己的默认模型。
便宜模型做初稿、贵模型做终稿——同一个 Bot 也能按任务切换。

---

## 技术栈

选型的唯一标准：**在真实负载下最快、最省、最不容易坏**。

| 层 | 选型 | 为什么 |
| --- | --- | --- |
| 桌面壳 | Electron 45 | Node 侧 Agent 内核 + 工具生态是核心资产 |
| UI | React 19 + Tailwind 4 + Base UI + Motion | 无样式原语 + 自建设计 token，不被组件库审美绑架 |
| 语言 | TypeScript 7（native 编译器） | 10x 编译速度 |
| 构建 | Vite 8 + electron-vite 6 | 主进程/预加载/渲染器三套构建开箱即用 |
| **数据** | **`node:sqlite`（Node 内置）** | 零原生编译、零 ABI 地狱、升级 Electron 不用 rebuild |
| 通信 | Hono + SSE | 标准 HTTP，未来手机端/PWA 直接复用 |
| 校验 | Zod 4 | RPC 边界、配置、工具参数共用一套 schema |
| 语义检索 | Transformers.js + bge-m3 | 纯 JS/WebGPU，零原生模块；10 万条向量 93ms |
| Computer Use | nut-js + UI Automation | UIA 优先能省掉 80% 的视觉模型成本 |
| 测试 | Vitest + Playwright | 单测 + 真 Electron E2E |

**关于"零原生依赖"**：除了 Computer Use 的 `nut-js`（有预编译二进制），其余全部是纯 JS。
这是刻意的取舍——**下载即用**比省几 MB 更重要。

---

## 架构（简版）

```
┌─────────────────────────────────────────────────┐
│  Electron 主进程                                 │
│  ├── HTTP + SSE 服务（127.0.0.1，随机端口）      │
│  ├── SQLite（唯一写者）                          │
│  └── worker_threads：每个 Bot 一个 Agent 循环    │
│         ├── 模型调用（流式）                     │
│         ├── 工具执行（子进程，隔离）             │
│         └── 权限判定 → 审批                      │
└─────────────────────────────────────────────────┘
              ↕ HTTP 命令 + SSE 事件流
┌─────────────────────────────────────────────────┐
│  渲染进程（React）                               │
│  └── 事件流折叠成 UI 状态（纯函数 reducer）      │
└─────────────────────────────────────────────────┘
```

**一条硬约束**：宿主（host）必须能脱离 Electron 独立运行。
渲染器只通过 HTTP/SSE 与它对话，不直接读数据库、不 import 主进程代码。
这样手机端 PWA 才能复用同一套后端。

---

## 第一次使用

1. 启动后点右上角「设置」
2. 填三样东西：网关地址（如 `https://your-gateway.example.com/v1`）、模型名（如 `deepseek-v4-pro`）、API Key
3. 点「测试连接」，看到"连上了"再保存

密钥经系统密钥库加密后存在本地（Windows DPAPI / macOS Keychain），**界面上只显示后 4 位**；
"测试连接"由宿主代发，明文密钥一步都不到渲染进程。密钥不进日志、不进对话历史、不进导出包。

---

## 数据在哪

```
~/.hibot/
├── config.json                 设置
├── secrets/                    密钥（Windows DPAPI / macOS Keychain）
├── hibot.db                    SQLite：会话、消息、任务、审批、用量
├── blobs/                      附件与产物（内容寻址，自动去重）
├── agents/<id>/                每个 Bot 的工作目录
│   ├── persona.md              人格
│   ├── memory/                 长期记忆（Markdown，可直接编辑）
│   └── tasks/<task>/           后台任务产物
├── logs/                       滚动日志（7 天）
└── backups/                    自动备份（保留 5 份）
```

**导出**：一键导出为 Markdown + JSON + 附件原文件。**不锁定格式**，别的工具能读。

---

## 隐私

| 项 | 默认 |
| --- | --- |
| 遥测 | **关闭** |
| 崩溃上报 | **关闭**（本地保存 dump，你决定要不要发） |
| 模型请求 | 直连你配置的端点，不经任何中间服务器 |
| 会话内容 | 只在本地，永不上传 |
| 网络监听 | 只绑 `127.0.0.1`，带随机 token + Origin 校验 |

**唯一会往外发的**：你主动配置的模型请求，和你主动选择的更新检查。

---

## 开发

```bash
# 需要 Node 24+
pnpm install
pnpm dev          # 启动开发环境
pnpm test         # 单元 + 集成测试
pnpm test:e2e     # Playwright 端到端（真 Electron）
pnpm build        # 生产构建
pnpm package:win  # 打 Windows 安装包
```

**不需要** Visual Studio Build Tools——因为不用 `better-sqlite3`。
`nut-js` 有预编译二进制，也不需要编译。

---

## 路线图

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| M1 | 内核可用：流式对话 + 工具调用 + 审批 + 建 Bot | 🚧 进行中 |
| M2 | 好看好用：设计系统、动效、生图、多窗口 | ⬜ |
| M3 | 可靠：崩溃恢复、断线重连、迁移、诊断包 | ⬜ |
| M4 | 公司内网部署：钉钉组织架构 + 用量上报 | ⬜ |
| M5 | 移动端 PWA（连你自己的电脑） | ⬜ |

---

## 许可

[MIT](LICENSE)

第三方组件的许可与声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

---

<div align="center">

**像一位靠谱又温暖的同事，不像一台服务器。**

</div>
