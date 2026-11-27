# 打包用二进制

这两个文件是构建安装包时用的**工具**，不是产品的一部分，也不随安装包分发。

| 文件 | 来源 | 许可 | sha256 |
| --- | --- | --- | --- |
| `7zSD.sfx` | 7-Zip 9.20 extra 包（<https://www.7-zip.org/a/7z920_extra.7z>），installer 型自解压模块 | LGPL-2.1+（含 unRAR 限制） | `d8849be5b6f5fbe1362a4f464ee10955ce4c58db8b1da84e7c9135e1afc68d78` |
| `7za.exe` | 7-Zip 25.01 extra 包（<https://www.7-zip.org/a/7z2501-extra.7z>），独立压缩器 | LGPL-2.1+（含 unRAR 限制） | `26817725650583d99ca3e617a618dd75c0f71bd316b5761780b7361f5f824cad` |
| `rcedit.exe` | electron/rcedit v2.0.0（<https://github.com/electron/rcedit>），改 PE 图标资源 | MIT | `3e7801db1a5edbec91b49a24a094aad776cb4515488ea5a4ca2289c400eade2a` |

**为什么放进仓库**：构建安装包要能离线跑。公司内网机器下载不了 7-zip.org，
而这两个文件合计不到 1 MB。

**为什么是 9.20 的 7zSD**：新版 7-Zip 不再随安装包分发 `7zSD.sfx`（installer 型
自解压模块），只有 9.20 的 extra 包还带着它。它只负责"解压 + 运行一个命令"，
格式十几年没变过，用它是安全的。

**rcedit 干什么用**：7z 自解压壳是别人编译好的 exe，默认图标是 7z 的。打包时用它把
壳的图标换成本产品的；改的是临时副本，这里的原始文件不动（它的 sha256 是上游值）。

用法见 `scripts/pack-setup.mjs`。
