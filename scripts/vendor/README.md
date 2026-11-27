# 打包用二进制

这两个文件是构建安装包时用的**工具**，不是产品的一部分，也不随安装包分发。

| 文件 | 来源 | 许可 | sha256 |
| --- | --- | --- | --- |
| `7zSD.sfx` | 7-Zip 9.20 extra 包（<https://www.7-zip.org/a/7z920_extra.7z>），installer 型自解压模块 | LGPL-2.1+（含 unRAR 限制） | `d8849be5b6f5fbe1362a4f464ee10955ce4c58db8b1da84e7c9135e1afc68d78` |
| `7za.exe` | 7-Zip 25.01 extra 包（<https://www.7-zip.org/a/7z2501-extra.7z>），独立压缩器 | LGPL-2.1+（含 unRAR 限制） | `26817725650583d99ca3e617a618dd75c0f71bd316b5761780b7361f5f824cad` |

**为什么放进仓库**：构建安装包要能离线跑。公司内网机器下载不了 7-zip.org，
而这两个文件合计不到 1 MB。

**为什么是 9.20 的 7zSD**：新版 7-Zip 不再随安装包分发 `7zSD.sfx`（installer 型
自解压模块），只有 9.20 的 extra 包还带着它。它只负责"解压 + 运行一个命令"，
格式十几年没变过，用它是安全的。

用法见 `scripts/pack-setup.mjs`。
