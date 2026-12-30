<h1 align="center">
  <img src="addon/chrome/content/icons/refolio.svg" width="40" height="40" align="absmiddle" alt=""> Refolio
</h1>

<p align="center">
  <a href="https://github.com/NebulaRaven/zotero-refolio/releases/latest"><img src="https://img.shields.io/github/v/release/NebulaRaven/zotero-refolio?style=flat-square&amp;color=842E3B&amp;label=release" alt="最新版本"></a>
  <a href="https://www.zotero.org/"><img src="https://img.shields.io/badge/Zotero-10%E2%80%9311-842E3B?style=flat-square" alt="Zotero 10–11"></a>
  <a href="https://github.com/NebulaRaven/zotero-refolio/releases"><img src="https://img.shields.io/github/downloads/NebulaRaven/zotero-refolio/total?style=flat-square&amp;color=486B74" alt="下载量"></a>
  <a href="https://github.com/NebulaRaven/zotero-refolio/actions/workflows/check.yml"><img src="https://img.shields.io/github/actions/workflow/status/NebulaRaven/zotero-refolio/check.yml?branch=main&amp;style=flat-square&amp;label=CI" alt="持续集成"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--or--later-555555?style=flat-square" alt="AGPL-3.0-or-later"></a>
</p>

<p align="center">
  <a href="https://github.com/NebulaRaven/zotero-refolio/releases/latest"><strong>下载插件</strong></a> · <a href="docs/guide.zh-CN.md">使用指南</a> · <a href="README.md">English</a>
</p>

Refolio 是 Zotero 插件 [Ethereal Style](https://github.com/MuiseDestiny/zotero-style) 的开源分支。它保留了 Style 的文库管理和 PDF 阅读功能，并支持中英文刊名匹配、期刊评级历史和引用分析。

## 主要功能

- **[期刊评级](docs/guide.zh-CN.md#期刊评级)**　按需显示影响因子、JCR 分区、中科院分区、CSSCI、CCF、UTD24 等指标，支持手动调整和历年评级管理。
- **[引用分析](docs/guide.zh-CN.md#引用分析)**　查找共同参考文献，在文库中追踪两篇论文之间的最短引用路径。
- **[文献图谱](docs/guide.zh-CN.md#文献图谱)**　通过共同作者、标签和笔记链接浏览相关文献，查看学者的师承关系。
- **[文库管理](docs/guide.zh-CN.md#文库管理)**　整理层级标签，给文献评分、标记阅读状态，保存常用的列布局。
- **[阅读与批注](docs/guide.zh-CN.md#阅读与批注)**　调整 PDF 背景和批注颜色，合并跨页高亮，记录阅读时间。

## 安装

支持 Zotero 10 和 11。如果已安装 Ethereal Style，请先停用。

界面语言跟随 Zotero，支持简体中文、繁体中文、英语、意大利语和俄语，其他语言显示英文。

1. 从[最新版本](https://github.com/NebulaRaven/zotero-refolio/releases/latest)下载 `.xpi` 文件。
2. 在 Zotero 中打开 **工具 → 插件**，点击齿轮，选择 **从文件安装插件…**，打开下载的文件。

安装后，可在 **工具 → Refolio · 功能设置** 中选择需要的功能。更改功能开关后，重启 Zotero。

如需在线查询期刊评级，请在设置中选择 EasyScholar 或 Garden，并填写对应的 API 密钥。

[数据与隐私](docs/guide.zh-CN.md#数据与隐私) · [反馈问题](https://github.com/NebulaRaven/zotero-refolio/issues) · [开发与翻译](docs/development.md)

## 致谢与许可

感谢 Polygon / MuiseDestiny 开发的 [Ethereal Style](https://github.com/MuiseDestiny/zotero-style)，以及 windingwind 和 MuiseDestiny 提供的 [zotero-addon-template](https://github.com/MuiseDestiny/zotero-addon-template/tree/bootstrap)。

Refolio 采用 [AGPL-3.0-or-later](LICENSE) 许可证。
