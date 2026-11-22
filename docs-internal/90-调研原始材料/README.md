# 调研原始材料（只读存档）

> 状态：存档 ｜ 抓取日期：2026-11-15 ｜ 负责人：research-writer

本目录是竞品调研的**原始证据**，供后续核对与复查。文档正文引用这里的文件，不要改动它们。

| 文件 | 内容 | 来源 |
| --- | --- | --- |
| `milind-soni__OpenMausBot.readme.md` / `.tree.txt` / `.pkg.json` | OpenMausBot 的 README、完整文件树（8088 个文件）、package.json | `raw.githubusercontent.com` / `api.github.com` |
| `modelflare-ai__AnyModelBot.*` | 同上（3713 个文件） | 同上 |
| `CopilotKit__OpenBot.*` | 同上（2590 个文件） | 同上 |
| `BotHarness__DeepSeekBot.*` | 同上（8763 个文件） | 同上 |
| `deepseek-ai__dsh-superagent-prototype.*` | 同上（216 个文件） | 同上 |
| `sa-000-philosophy.md` … `sa-007-architecture.md` | SuperAgent 原型的设计文档（哲学 / 领域模型 / 授权 / 执行 / 架构） | `deepseek-ai/dsh-superagent-prototype/docs/` |
| `amb-superagent.md` | AnyModelBot 对 SuperAgent 的落地改写（它明确写了"从 dsh-superagent 学到了什么、没拿什么"） | `modelflare-ai/AnyModelBot/docs/blog/` |
| `openbot-arch.md` / `dsb-arch.md` / `amb-dev.md` | OpenBot 架构、Tobs 架构、AnyModelBot 开发文档 | 各自仓库 |

**说明**：Star 数、语言、许可、最近推送时间均来自 2026-11-15 的 GitHub API 快照，是时点数据，不是趋势。

**重新抓取方式**（材料过期时）：

```bash
curl -s https://api.github.com/repos/<owner>/<repo>            # 元数据
curl -s "https://api.github.com/repos/<owner>/<repo>/git/trees/main?recursive=1"  # 文件树
curl -s https://raw.githubusercontent.com/<owner>/<repo>/main/README.md          # README
```
