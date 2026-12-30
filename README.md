<h1 align="center">
  <img src="addon/chrome/content/icons/refolio.svg" width="40" height="40" align="absmiddle" alt=""> Refolio
</h1>

<p align="center">
  <a href="https://github.com/NebulaRaven/zotero-refolio/releases/latest"><img src="https://img.shields.io/github/v/release/NebulaRaven/zotero-refolio?style=flat-square&amp;color=842E3B&amp;label=release" alt="Latest release"></a>
  <a href="https://www.zotero.org/"><img src="https://img.shields.io/badge/Zotero-10%E2%80%9311-842E3B?style=flat-square" alt="Zotero 10–11"></a>
  <a href="https://github.com/NebulaRaven/zotero-refolio/releases"><img src="https://img.shields.io/github/downloads/NebulaRaven/zotero-refolio/total?style=flat-square&amp;color=486B74" alt="Downloads"></a>
  <a href="https://github.com/NebulaRaven/zotero-refolio/actions/workflows/check.yml"><img src="https://img.shields.io/github/actions/workflow/status/NebulaRaven/zotero-refolio/check.yml?branch=main&amp;style=flat-square&amp;label=CI" alt="Build status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--or--later-555555?style=flat-square" alt="AGPL-3.0-or-later"></a>
</p>

<p align="center">
  <a href="https://github.com/NebulaRaven/zotero-refolio/releases/latest"><strong>Download</strong></a> · <a href="docs/guide.md">User guide</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

Refolio is an open-source fork of [Ethereal Style](https://github.com/MuiseDestiny/zotero-style) for Zotero. It matches journals by their Chinese and English titles, keeps a history of journal ratings, and maps citations between papers in your library.

## Features

- **[Journal metrics](docs/guide.md#journal-metrics)** Choose which labels to display, including impact factors, JCR quartiles, CAS rankings, CSSCI, CCF, and UTD24. Edit individual values and manage past ratings.
- **[Citation analysis](docs/guide.md#citation-analysis)** Find shared references and trace the shortest path from one paper to another through citations saved in your library.
- **[Literature graphs](docs/guide.md#literature-graphs)** Explore papers by shared authors, tags, and linked notes. Trace relationships between researchers and their advisors.
- **[Library organization](docs/guide.md#library-organization)** Organize nested tags, rate papers, track reading status, and save column layouts.
- **[Reading and annotation](docs/guide.md#reading-and-annotation)** Customize PDF backgrounds and annotation colors, merge highlights across pages, and track reading time.

## Installation

Refolio supports Zotero 10 and 11. If you have Ethereal Style installed, disable it first.

The interface follows Zotero's language and is available in English, Simplified Chinese, Traditional Chinese, Italian, and Russian. Other languages fall back to English.

1. Download the `.xpi` file from the [latest release](https://github.com/NebulaRaven/zotero-refolio/releases/latest).
2. In Zotero, open **Tools → Plugins**, click the gear icon, choose **Install Plugin From File…**, and select the downloaded file.

Open **Tools → Refolio · Settings** to choose which features to enable. Restart Zotero after enabling or disabling a feature.

For online journal metrics, select EasyScholar or Garden and enter the provider’s API key.

[Data and privacy](docs/guide.md#data-and-privacy) · [Report an issue](https://github.com/NebulaRaven/zotero-refolio/issues) · [Development and translation](docs/development.md)

## Credits and license

Thanks to Polygon / MuiseDestiny for [Ethereal Style](https://github.com/MuiseDestiny/zotero-style) and to windingwind and MuiseDestiny for [zotero-addon-template](https://github.com/MuiseDestiny/zotero-addon-template/tree/bootstrap).

Refolio is licensed under [AGPL-3.0-or-later](LICENSE).
