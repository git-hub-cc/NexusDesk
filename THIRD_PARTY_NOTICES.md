# 第三方声明

NexusDesk 自有代码采用 Apache License 2.0，正文见仓库根目录的 `LICENSE`；安装包中对应文件为 `licenses/NexusDesk-LICENSE.txt`。第三方组件、随包软件、模型及运行库分别遵循其各自许可证，不因被 NexusDesk 使用、调用或分发而改为 Apache-2.0。

本文是第三方来源和许可材料的索引，不代替各组件的许可证、版权声明、NOTICE 或其他授权条款，也不是完整的第三方合规审查结论。具体义务以实际使用和分发版本的许可证、集成方式及构建配置为准。

## 前端、网站和 Rust 依赖

- 桌面前端的直接依赖见 `package.json`，解析版本及传递依赖见 `package-lock.json`。包括 React、CodeMirror、xterm.js、React Flow、PDF.js 等。
- 官网的直接依赖见 `content/website/package.json`，解析版本及传递依赖见 `content/website/package-lock.json`。包括 Astro、Pagefind 等。
- Rust 直接依赖见 `src-tauri/Cargo.toml`，解析版本及传递依赖见 `src-tauri/Cargo.lock`。包括 Tauri、SQLite 相关库、Git 和 SSH 相关库、sherpa-onnx、ONNX Runtime 相关库等。
- 每个依赖的许可证、版权及附加声明以该版本发行包或对应源码中的材料为准。锁文件用于定位版本，不能代替许可证全文；构建后嵌入产物的依赖也需要检查。

## 随包软件与外部工具

完整版可能携带下列软件；其他版本也可能调用用户已有或按需安装的软件。随包软件和系统中已有软件应按实际来源分别识别。

| 软件 | 上游来源 | 项目中的使用方式与核对重点 |
| --- | --- | --- |
| Android Platform Tools / ADB | <https://developer.android.com/tools/releases/platform-tools> | Android 设备连接；核对实际发行包的许可及再分发条件 |
| scrcpy | <https://github.com/Genymobile/scrcpy> | Android 投屏及服务端通信；保留实际版本及依赖的授权材料 |
| FFmpeg / FFprobe | <https://ffmpeg.org/legal.html> | 媒体处理；许可取决于实际构建选项、编解码器及外部库 |
| yt-dlp | <https://github.com/yt-dlp/yt-dlp> | 视频下载；检查所分发可执行文件及其内置依赖的许可，不能只查看主仓库许可证 |
| Git for Windows / PortableGit | <https://gitforwindows.org/> | Git 命令行工具；检查完整发行包内 Git 及其他组件的许可与源码提供要求 |
| LibreOffice | <https://www.libreoffice.org/about-us/licenses/> | Office 文档转换；核对随包 MSI 及所含组件的许可、声明和源码提供要求 |
| Codex CLI | [OpenAI Codex CLI](https://github.com/openai/codex) | 随 Full 分发官方 Windows x64 发行包及对应的 LICENSE 和 NOTICE。模型服务和账号适用各自条款 |

完整版下载逻辑见 `scripts/download-full-software.mjs`。自动解析时生成的 `release/software-lock.json` 记录版本、来源和 SHA256；发布流程将其保存为 `software-provenance` artifact。手工准备软件时也应保留等效记录。哈希校验用于确认文件一致性，不代表已获得分发授权。

## 浏览器运行时、模型和本机运行库

| 组件 | 来源或已有材料 | 说明 |
| --- | --- | --- |
| Microsoft Edge WebView2 | <https://developer.microsoft.com/microsoft-edge/webview2/> | Windows 内置浏览器依赖的运行时；其许可不由本项目的 Apache-2.0 替代 |
| OCR 模型与词表 | `src-tauri/resources/ocr/` | 当前包含 `LICENSE` 和 `SHA256SUMS`；许可证标注 PaddlePaddle Authors、Apache-2.0。还需核实每个模型及转换产物的准确来源和对应授权 |
| SenseVoice 模型与词表 | <https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17> | 当前模型 revision 为 `2365baeacb507f821a0c8120fcee3d484dba7a07`；模型、转换版本和词表需分别核实授权，不能仅根据推理引擎许可证判断 |
| sherpa-onnx | <https://github.com/k2-fsa/sherpa-onnx> | 本地语音推理引擎及 C API 运行库；检查实际 crate 和 DLL 的许可材料及依赖 |
| ONNX Runtime | <https://github.com/microsoft/onnxruntime> | 本机推理运行库；检查实际 DLL 的许可证和第三方声明 |
| DirectML | `src-tauri/resources/runtime/DirectML-LICENSE.txt` | 当前随附许可为 MIT，需随所分发 DLL 保留；不覆盖其他运行库 |
| Microsoft ConPTY | [Windows Terminal v1.25.3131.0](https://github.com/microsoft/terminal/releases/tag/v1.25.3131.0) | Windows 安装包随附 `Microsoft.Windows.Console.ConPTY` 1.25.261109001 的 `conpty.dll` 和 `OpenConsole.exe`。MIT 许可证见 `src-tauri/resources/runtime/conpty/LICENSE`，安装路径为 `licenses/ConPTY-LICENSE.txt`。NuGet 包 SHA-256 为 `2d4f846e9b59ab85977d4d15022c696b36e5400f6320608be1c75d3d0195fee7`。 |

标准打包配置保留 OCR 目录内的许可材料及 DirectML 许可，并将本项目许可证和本声明放入安装资源的 `licenses/` 目录。其他软件、模型及运行库仍需补齐其适用的授权材料；本声明不能替代这些文件。

## 发布前检查

1. 按实际安装包列出全部第三方软件、依赖、模型和运行库，确认版本、来源、集成方式及适用许可证。
2. 保留所需许可证全文、版权声明、NOTICE、修改说明及其他分发材料。源码仓库和安装包分别满足其适用要求。
3. 对要求提供对应源码的组件，落实与分发二进制匹配、符合条款的源码提供方式；不能默认一个上游首页链接就足够。
4. 尚未确认再分发授权或缺少必要材料的第三方产物，不应随公开安装包发布；先核实授权并补齐材料。
5. 在线服务、网站内容、账号、商标和下载内容遵循各自条款；开源软件许可证不自动授予这些权利。

当前仍需逐项核实上述依赖及随包产物，特别是模型授权、完整软件发行包和运行库第三方声明。更新依赖或软件构建时，应同步更新此索引和随附材料。
