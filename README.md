# HiBot

一个运行在本地电脑上的 AI 同事团队。你可以创建多个 Bot，为它们配置不同的人格、模型和权限，并让它们在私聊、群聊或后台任务中协作。

HiBot 使用你配置的 OpenAI 兼容模型端点。会话、Bot 配置和工作文件保存在本机。

## 功能

- 创建多个独立 Bot，配置人格、模型和工具权限
- 流式对话、群聊协作和后台任务
- 对文件与命令等高影响操作进行审批
- 本地保存会话、记忆、附件和任务产物
- 导出和导入应用数据
- 支持 OpenAI 兼容 API，包括自建网关和本地模型服务

## 获取与运行

从 [GitHub Releases](https://github.com/tinglan-ai/HiBot/releases) 下载适合你系统的版本。Windows 便携版下载 ZIP，解压后运行 `HiBot.exe`。

首次启动时，在设置向导中填写模型服务地址、模型名称和 API Key，并测试连接。API Key 由应用保存在本机，不要提交到代码仓库或 issue。

## 从源码运行

需要 Node.js 22.12 或更高版本，以及 pnpm 9。

```bash
git clone https://github.com/tinglan-ai/HiBot.git
cd HiBot
pnpm install
pnpm dev
```

## 开发与测试

```bash
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm test:e2e
```

## 项目结构

| 路径 | 内容 |
| --- | --- |
| `apps/desktop` | Electron 桌面应用 |
| `packages/host` | 本地服务、Agent 执行与工具编排 |
| `packages/store` | SQLite 数据存储与迁移 |
| `packages/protocol` | 应用内部协议与类型 |
| `packages/tools` | 内置工具 |
| `packages/llm` | 模型接入 |
| `e2e` | Playwright 端到端测试 |

## 贡献

欢迎提交 issue 和 pull request。提交前请运行 `pnpm build`、`pnpm typecheck`、`pnpm lint` 和 `pnpm test`。涉及用户可见行为的改动，请附上复现步骤或截图。

请勿在 issue、日志、测试数据或提交中包含 API Key、会话内容、个人文件路径或其他敏感信息。

## 隐私与安全

模型请求会发送到你自行配置的服务端点。应用数据默认保存在本机。请在使用前确认你配置的模型服务的数据处理方式。

发现安全问题时，请勿在公开 issue 中提交密钥、个人数据或可直接利用的敏感细节。请联系仓库维护者进行私下报告。

## 许可

HiBot 以 Apache License 2.0 发布，详见 [LICENSE](LICENSE) 和 [NOTICE](NOTICE)。
