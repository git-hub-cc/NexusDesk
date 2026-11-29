---
title: 安装与下载
description: 了解 Windows 三种安装包的区别，选择适合自己的 NexusDesk。
group: 使用指南
order: 1
icon: arrow
---

## 获取安装包

前往 [GitHub Releases](https://github.com/git-hub-cc/NexusDesk/releases) 查看已发布的版本和附件。可下载的安装包以对应发布页为准；若尚未提供附件，可参考开发文档自行构建。

## 版本怎么选

| 版本 | 文件名后缀 | 内置语音模型 | 功能依赖软件 | 适合场景 |
| --- | --- | --- | --- | --- |
| 轻量版 | `-no-stt.exe` | 首次使用时下载 | 按需安装 | 希望按需配置 |
| 内置模型版 | `-stt.exe` | 已包含 | 按需安装 | 希望直接使用本地语音识别 |
| 完整版 | `-full.exe` | 已包含 | 包含 ADB、scrcpy、FFmpeg、yt-dlp、Git、LibreOffice | 希望集中准备相关依赖 |

以上为项目打包支持的类型，不代表每个 Release 均包含全部类型。

## 安装前准备

当前说明面向 Windows 安装包。完整版需要可正常运行的 WinGet（Microsoft 应用安装程序），软件查询可能需要访问网络，因此不保证完全离线安装。

轻量版的语音模型下载需要访问 Hugging Face。Word、PowerPoint 和旧版 Excel 的预览依赖 LibreOffice；PDF 和新版 Excel 的预览不依赖它。

## 更新与迁移

三种安装包统一使用 NexusDesk 应用名称与卸载注册信息。检测到旧版 `NexusDesk-full` 或 `NexusDesk-stt` 时，安装阶段会先卸载旧主程序，并尝试沿用旧目录、保留随包软件。迁移失败会中止安装。

系统安装的 LibreOffice 在卸载 NexusDesk 时保留。
