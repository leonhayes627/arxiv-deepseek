# 本地排版组件和源代码

Windows 版携带以下相互独立的命令行程序、宏包、字体与文档。译读通过本机进程调用这些程序。仅使用 hjfy-pdflatex 编译论文。其他工具分别处理参考文献、插图或已经生成的 PDF。译文由用户配置的 DeepSeek 官方 API 生成。

## 组件

- [hjfy-pdflatex v0.1.4](https://github.com/nwind/hjfy-pdflatex/releases/tag/v0.1.4) 的 Windows x86-64 程序来自开发者发行包，随附说明及 GPL 许可证。源码对应提交 1221d7f2748497ae830318c0e93bab34500de7cf。译读未改动该程序。该开源实现与幻觉翻译的客户端、在线服务独立分发。
- [TeX Live](https://www.tug.org/texlive/) 2026 的部分宏包、字体、BibTeX、Kpathsea 和配套运行库来自 TUG 发布的 Windows 软件包。译读自行选择文件、生成文件名索引、语言表、字体映射、格式文件和少量 PK 字体。构建时使用 METAFONT 与 gftopk，两者不安装到阅读器。此目录是定制的运行环境。各组件按其各自条款提供。请参阅 LICENSE.TL.txt、LICENSE.CTAN.txt、TeXLive-packages.txt 和 TeXLive-notices.txt。
- [Ghostscript 10.08.1](https://github.com/ArtifexSoftware/ghostpdl-downloads/releases/tag/gs10081) 使用 TeX Live 的 tlgs.windows 版本，仅在准备旧版 PostScript 插图时通过命令行调用。许可证与发行说明保存在 tlpkg/tlgs 下的 COPYING 和 README.TEXLIVE。该版本使用 GNU AGPL。安装包不注册系统级 Ghostscript。
- [Poppler 25.02.0](https://poppler.freedesktop.org/releases.html) 的 pdfinfo、pdftoppm、pdftotext 来自 TeX Live 的 wintools.windows，用于读取和检查 PDF。随附 Poppler-COPYING.txt 和 Poppler-COPYING3.txt。
- [Noto CJK](https://github.com/notofonts/noto-cjk/tree/f8d157532fbfaeda587e826d4cd5b21a49186f7c) 提供备用简体中文字体，使用 SIL Open Font License 1.1。版权和授权见字体内的元数据、Noto.txt、Serif-LICENSE.txt 和 Sans-LICENSE.txt。
- Node.js、WebView2 SDK 和前端依赖的许可证另存于运行目录的 licenses 下。Edge WebView2 运行时由系统提供。

## 获取源码

[同一版本的 GitHub Release](https://github.com/leonhayes627/arxiv-deepseek/releases/tag/v1.1.0) 提供应用源码和 pdfTeX-Support-Sources.zip。后者包含排版引擎源码、Cargo 依赖源码、TeX Live 源码及所选官方软件包、Ghostscript 和 Poppler 源码、字体、许可证与逐文件校验表。压缩包里的 inputs 目录可以离线重建排版组件。应用的构建代码和本地配置见项目里的 desktop/build-pdftex.py、desktop/pdftex.lock.json 和 desktop/build.mjs。

TeX Live 软件包以固定版本和 SHA-512 校验值记录。在线镜像可能随着 TeX Live 更新而不再保留这些版本，推荐用发行版附件离线准备。请查看主项目的 README.md 了解构建步骤。
