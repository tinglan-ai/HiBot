# DS-Bot 借鉴清单

对照基线：DS-Bot v0.4.3（5a9dc8d）的桌面界面与 HiBot 当前 renderer 源码。结论：HiBot 已有成熟 token 和多数关键模式，不做全量换肤；优先只调整可识别的小细节。下列数值是可试验的设计参考，不是要求覆盖现有 token。实现全部在 HiBot 重写，不复制代码、图标或品牌资产。

状态口径：已有 = HiBot 已具备相同能力；需调整 = 能力已有但视觉参数/状态表达可优化；没有 = 当前检视的界面尚未发现该能力。落点均为 HiBot 文件。

## A 档：直接学（token 级）

| 借鉴项 → 具体参考值 | HiBot 落点文件 | 工作量 | 为什么值得 | 现状 |
|---|---|---|---|---|
| 配色语义 → 语义 token 而非硬编码；主文本/次文本/弱文本三级，强调色单一突出 | [00-tokens.css](../apps/desktop/src/renderer/src/styles/00-tokens.css) | 小 | 主题切换一致、易维护 | 已有 |
| 中性色阶 → 11 档 #fff 至 #130e0c；避免用固定阶直接做暗色表面 | [00-tokens.css](../apps/desktop/src/renderer/src/styles/00-tokens.css) | 小 | 层次更稳，暗色不反白 | 已有 |
| 间距刻度 → 4/8/12/16/20/24/32/40/64px | [00-tokens.css](../apps/desktop/src/renderer/src/styles/00-tokens.css) | 小 | 对齐节奏统一 | 已有 |
| 圆角刻度 → 6/8/10/12px 为控件与小卡主档；大容器不超过 18px | [00-tokens.css](../apps/desktop/src/renderer/src/styles/00-tokens.css) | 小 | 当前大卡半径可收敛，减少“处处圆润” | 需调整 |
| 字号字重 → 正文 14px/400，辅助 12px/400，标题 16px/600，面板标题 20px/600；行高 1.4–1.5 | [00-tokens.css](../apps/desktop/src/renderer/src/styles/00-tokens.css) | 小 | 密度与可读性兼顾 | 需调整 |
| 阴影 → 轻卡片 0 1px 2px rgb(0 0 0 / 4%)；浮层 0 12px 32px -12px rgb(0 0 0 / 14%) | [00-tokens.css](../apps/desktop/src/renderer/src/styles/00-tokens.css) | 小 | 层级明确但不显厚重 | 已有 |
| 动效 → 快 120ms、常规 180ms、缓入场 200ms；ease-out cubic-bezier(.2,0,0,1)；避免无限闪烁 | [00-tokens.css](../apps/desktop/src/renderer/src/styles/00-tokens.css)、[05-base.css](../apps/desktop/src/renderer/src/styles/05-base.css) | 小 | 交互响应轻快，减少持续刺激 | 需调整 |
| 状态色 → 运行强调色+轻脉冲约 1.3s；成功绿、失败红、审批等待琥珀；颜色必须配文字/图标 | [40-cards.css](../apps/desktop/src/renderer/src/styles/40-cards.css)、[70-approvals.css](../apps/desktop/src/renderer/src/styles/70-approvals.css) | 小 | 一眼辨状态且不只依赖颜色 | 需调整 |
| 层级关系 → 页面底、面板、浮层三层；细边框优先，阴影只给浮层与少数卡片 | [00-tokens.css](../apps/desktop/src/renderer/src/styles/00-tokens.css)、[10-layout.css](../apps/desktop/src/renderer/src/styles/10-layout.css) | 小 | 降低全屏卡片感 | 需调整 |

## B 档：按 HiBot 条件重写

| 借鉴项 → 具体值/模式 | HiBot 落点文件 | 工作量 | 为什么值得；重写注意 | 现状 |
|---|---|---|---|---|
| 气泡/扁平切换 → user 气泡最大约 86% 行宽，flat 可用 100%；Bot 正文保持文档流 | [message-row.tsx](../apps/desktop/src/renderer/src/features/chat/components/message-row.tsx)、[message-row.css](../apps/desktop/src/renderer/src/features/chat/components/message-row.css)、[00-tokens.css](../apps/desktop/src/renderer/src/styles/00-tokens.css) | 中 | 提升长文阅读选择；设定稳定布局，兼顾虚拟滚动、键盘与窄窗。不能搬其 DSH/vanilla 绑定结构 | 需调整 |
| 工具卡状态化 → 34px 左右卡头；图标、动作、结果分层；状态文字常驻，运行 1.3s 轻脉冲，错误停动画 | [tool-card.tsx](../apps/desktop/src/renderer/src/features/chat/components/tool-card.tsx)、[40-cards.css](../apps/desktop/src/renderer/src/styles/40-cards.css) | 小 | HiBot 已有状态色和图标族；可让图标随状态/工具族更清晰。React 重写，不复制 DOM 事件 | 需调整 |
| 设置分组与锚点 → 左侧分组导航，单页滚动定位，标题可见；快捷搜索可后续评估 | [settings-panel.tsx](../apps/desktop/src/renderer/src/features/settings/components/settings-panel.tsx)、[45-settings.css](../apps/desktop/src/renderer/src/styles/45-settings.css) | 中 | 现有分类与设置区已存在，改善长表单定位；保留焦点管理、窄窗口与当前弹层契约 | 需调整 |
| 侧栏状态指示 → 6–7px 状态点，运行脉冲约 1.3s，错误/离线静态并带文字或 tooltip | [10-layout.css](../apps/desktop/src/renderer/src/styles/10-layout.css)、[App.tsx](../apps/desktop/src/renderer/src/App.tsx) | 中 | 快速扫描 Bot 活跃状态；不可只靠色点，避免无意义常驻动画 | 需调整 |
| 输入候选与引用 → 候选项约 36px 高、名称截断、箭头选择、Esc 关闭；引用作为可移除附件显示 | [App.tsx](../apps/desktop/src/renderer/src/App.tsx)、[35-composer.css](../apps/desktop/src/renderer/src/styles/35-composer.css) | 中 | @候选已有，优先核对触控/焦点/无结果；引用必须可读、可移除，不能只做视觉占位 | 需调整 |
| 群成员与委派 → 头像 + 名称 + 角色，委派关系以简洁标记/状态呈现 | [App.tsx](../apps/desktop/src/renderer/src/App.tsx)、[84-group.css](../apps/desktop/src/renderer/src/styles/84-group.css)、[message-row.tsx](../apps/desktop/src/renderer/src/features/chat/components/message-row.tsx) | 中 | 便于理解谁在执行；对齐 HiBot 自有数据模型与长名称换行边界，不复制其团队组件 | 需调整 |

## C 档：别碰

| 借鉴项 → 具体值/边界 | HiBot 落点文件 | 工作量 | 为什么不做 | 现状 |
|---|---|---|---|---|
| DSH 注入式结构、宿主选择器、桥接假设 → 不引入 | [App.tsx](../apps/desktop/src/renderer/src/App.tsx)、[main.tsx](../apps/desktop/src/renderer/src/main.tsx) | 大 | 依赖其宿主契约，和 HiBot 自研 React/Electron 生命周期冲突 | 没有 |
| 整页设置实现、终端/浏览器等大功能界面 → 不搬；首屏 JS gzip 上限 120 KB，内部目标 115 KB，首屏 0 Zod 特征 | [main.tsx](../apps/desktop/src/renderer/src/main.tsx)、[settings-panel.tsx](../apps/desktop/src/renderer/src/features/settings/components/settings-panel.tsx) | 大 | 明显增加体积和依赖；只在需求成立时独立设计与拆包 | 没有 |
| 品牌资产、DS Bot 名称/logo、其标识性图形 → 不采用 | HiBot 自有品牌资源（按需） | 小 | 避免商标与官方关系误认 | 没有 |

## HiBot 已有 vs 缺失

- 已有：语义色/中性色、间距与字号阶、阴影及动效 token；两栏布局；用户气泡与 Bot 文档流；工具状态色和工具族图标；设置分区；@成员候选及键盘操作；委派标记；暗色与减少动态效果支持。
- 需调整：卡片圆角和层级的克制程度；状态图标/状态文字的语义一致性；动效的时长与静态降级；消息布局切换是否作为明确偏好；长设置页定位效率；侧栏运行/离线扫描提示；候选与委派的细节一致性。
- 没有：按 DS-Bot 的 DSH 注入层实现；全功能桌面设置控制台及其宿主特有面板。此处“没有”不表示 HiBot 缺少产品必需功能。

## Top 5（按性价比）

1. 工具卡状态图标跟随状态，沿用现有图标与 token，不改数据流；小，提升状态辨识。
2. 收敛大卡圆角到 8–12px 档，并清理局部硬编码；小，界面更利落。
3. 统一动效到 120/180/200ms，并验证 reduced-motion 下无持续动画；小，反馈一致且照顾敏感用户。
4. 设置区补齐当前分组的快速定位/滚动反馈，先复用既有 section 列表；中，长设置更好找。
5. 在现有 @候选中统一头像/名称/角色行高与空结果反馈；小至中，降低群聊误选。

验收边界：界面改动后检查首屏 gzip ≤120 KB（目标 ≤115 KB）且不含 Zod 特征；不引入 DS-Bot 源文件。本文只记录设计参数与模式，未复制参考代码或品牌素材。