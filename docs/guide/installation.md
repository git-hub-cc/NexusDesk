---
title: 安装与下载
description: 了解 Windows 三种安装包的区别，选择适合自己的 NexusDesk。
group: 使用指南
order: 1
icon: arrow
---

## 获取安装包

前往 [GitHub Releases](https://github.com/git-hub-cc/NexusDesk/releases) 查看已发布的版本和附件。可下载的安装包以对应发布页为准；若尚未提供附件，可参考开发文档自行构建。

WinGet 上架后，可用以下命令安装或更新轻量版。如果 `winget search NexusDesk` 找不到程序包，请从 GitHub Releases 下载文件名以 `-no-stt.exe` 结尾的安装包。

```powershell
winget install NexusDesk
```

## 版本怎么选

| 版本 | 文件名后缀 | 内置语音模型 | 内置 OCR 模型 | 功能依赖软件 | 适合场景 |
| --- | --- | --- | --- | --- | --- |
| 轻量版 | `-no-stt.exe` | 首次使用时下载 | 已包含 | 按需安装 | 希望按需配置 |
| 内置模型版 | `-stt.exe` | 已包含 | 已包含 | 按需安装 | 希望直接使用本地语音识别 |
| 完整版 | `-full.exe` | 已包含 | 已包含 | 包含 ADB、scrcpy、FFmpeg、yt-dlp、Git、LibreOffice、Codex CLI | 希望集中准备相关依赖 |

以上为项目打包支持的类型，不代表每个 Release 均包含全部类型。

### 模型说明与下载

**OCR 模型**用于本地图片文字识别，三个版本均已内置，安装后无需额外下载即可使用。包含 PP-OCRv4 文字检测模型、文字识别模型、方向分类模型及词表，可单独下载：

操作步骤见[截图、文字识别与贴图](../../features/screenshot/)。

- [文字检测模型（ch_PP-OCRv4_det_infer.onnx）](https://github.com/git-hub-cc/NexusDesk/raw/refs/heads/master/src-tauri/resources/ocr/ch_PP-OCRv4_det_infer.onnx)
- [文字识别模型（ch_PP-OCRv4_rec_infer.onnx）](https://github.com/git-hub-cc/NexusDesk/raw/refs/heads/master/src-tauri/resources/ocr/ch_PP-OCRv4_rec_infer.onnx)
- [方向分类模型（cls.onnx）](https://github.com/git-hub-cc/NexusDesk/raw/refs/heads/master/src-tauri/resources/ocr/cls.onnx)
- [识别词表（keys.txt）](https://github.com/git-hub-cc/NexusDesk/raw/refs/heads/master/src-tauri/resources/ocr/keys.txt)

**语音模型**使用 SenseVoice，支持中文、英语、日语、韩语和粤语的本地语音识别。内置模型版与完整版已包含模型；轻量版首次使用时下载，准备完成后可离线识别。以下下载地址与项目打包使用的固定版本一致，模型和词表合计约 239 MB：

- [语音识别模型（model.int8.onnx）](https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/model.int8.onnx)
- [语音词表（tokens.txt）](https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/tokens.txt)

## 安装前准备

当前说明面向 Windows 安装包。完整版在本机检测工具，按需提取内置软件包。Codex CLI 会在内置版本发生变化或文件不完整时重新部署。内置软件的检测和安装无需 WinGet 或网络。若系统缺少安装程序要求的运行库，安装程序仍可能需要联网下载。

轻量版的语音模型下载需要访问 Hugging Face。Word、PowerPoint 和旧版 Excel 的预览依赖 LibreOffice；PDF 和新版 Excel 的预览不依赖它。

## 更新与迁移

三种安装包统一使用 NexusDesk 应用名称与卸载注册信息。检测到旧版 `NexusDesk-full` 或 `NexusDesk-stt` 时，安装阶段会先卸载旧主程序，并尝试沿用旧目录、保留随包软件。迁移失败会中止安装。

系统安装的 LibreOffice 在卸载 NexusDesk 时保留。
