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

## WinGet 使用国内镜像

在中国大陆网络环境下，如果 WinGet 官方源访问缓慢，可将 `winget` 源切换为中科大镜像。请以管理员身份打开 PowerShell，依次执行：

```powershell
winget source remove --name winget
winget source add --name winget --arg https://mirrors.ustc.edu.cn/winget-source
winget source update --name winget
winget source list
```

确认列表中 `winget` 对应的地址为 `https://mirrors.ustc.edu.cn/winget-source`，再执行搜索验证：

```powershell
winget search --id 7zip.7zip --exact --source winget
```

能正常返回软件信息即表示该源可用于查询。`msstore` 和 `winget-font` 无需调整。镜像主要加速软件索引访问，安装包仍可能从软件发布者的网站下载，因此不保证安装包下载加速。

若镜像不可用，可移除镜像并恢复官方源；如果镜像添加失败后已没有名为 `winget` 的源，则跳过第一条命令：

```powershell
winget source remove --name winget
winget source add --name winget --arg https://cdn.winget.microsoft.com/cache
winget source update --name winget
winget source list
```

## 更新与迁移

三种安装包统一使用 NexusDesk 应用名称与卸载注册信息。检测到旧版 `NexusDesk-full` 或 `NexusDesk-stt` 时，安装阶段会先卸载旧主程序，并尝试沿用旧目录、保留随包软件。迁移失败会中止安装。

系统安装的 LibreOffice 在卸载 NexusDesk 时保留。
