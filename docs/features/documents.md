---
title: 文档，随手即阅
description: 打开 PDF、Word、PowerPoint 和 Excel，在工作区内快速查看资料。
group: 功能介绍
order: 2
featured: true
icon: document
---

## 打开即预览

在文件树中打开文档，或将文件拖入应用窗口，即可进入只读预览。远程文档需要先保存到本地。

| 类型 | 预览能力 | 依赖 |
| --- | --- | --- |
| PDF | 连续滚动、缩放、适合宽度和页码定位 | 无需 LibreOffice |
| Word / PowerPoint | 转换为 PDF 后预览，幻灯片显示为静态页面 | LibreOffice |
| Excel `.xlsx` | 工作表切换、搜索、虚拟滚动 | 无需 LibreOffice |
| 旧版 `.doc` / `.ppt` / `.xls` | 先转换为新版格式再预览 | LibreOffice |

## Office 转换

可通过应用的软件管理安装 LibreOffice，也支持系统安装和 Scoop 安装。自定义安装目录需将 `program` 目录加入 PATH，再重新启动应用。

转换在本机执行，不修改原文件。转换任务串行执行，每次最多 120 秒，结果缓存于应用缓存目录的 `office-preview` 中。

## 预览范围

Excel 最多预览前 100,000 行、256 列，读取单元格已保存的值，不重新计算公式，也不还原图表及完整样式。

加密文档请先在本地应用中解除密码保护。加载失败时可重试，或通过“本地打开”使用其他应用查看。
