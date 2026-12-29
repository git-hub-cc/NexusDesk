---
title: 维护项目官网
description: 编辑 Markdown 内容、预览网站和配置 GitHub Pages 部署。
group: 开发与维护
order: 2
---

## 目录与环境

仓库中的 `content/docs/` 保存网站内容，`content/website/` 保存 Astro 网站代码。网站依赖独立安装，要求 Node.js 26.x。GitHub Actions 使用 Node.js 26。

资源准备脚本使用 React 和 Lucide 生成 SVG 图标，相关构建依赖在 `content/website/package.json` 中独立声明。升级桌面应用的 React、React DOM 或 Lucide 时，同步更新网站依赖及锁文件，保持 React 与 React DOM 的版本一致，并确保网站与桌面应用使用同一版本的 Lucide。

## 本地预览

在项目根目录执行：

```powershell
npm --prefix content/website ci
npm --prefix content/website run dev
```

按终端输出地址访问 `/NexusDesk/`。开发模式下搜索索引尚未生成，搜索会提示先构建预览。

检查最终效果与全文搜索：

```powershell
npm --prefix content/website run build
npm --prefix content/website run preview
```

## 添加文档

在 `content/docs/` 的相应子目录新建 `.md` 文件，添加 Frontmatter：

```yaml
---
title: 文档标题
description: 一句简洁的内容介绍。
group: 使用指南
order: 4
---
```

分组可选“功能介绍”“使用指南”“开发与维护”“更新记录”。添加文档后自动生成路由、侧栏和搜索索引。`featured: true` 用于将文档展示为首页功能卡片，`icon` 可选 `code`、`document`、`music`、`mic`、`arrow`、`grid`。

首页文案、亮点和下载区文案在 `content/docs/index.md` 维护。新增内容会在构建时校验字段。

## 图片和文档链接

图片存放在 `content/docs/assets/`，构建前复制到网站静态资源目录。Markdown 中使用相对路径以兼容项目子路径部署，例如功能文档引用图片：

```markdown
![应用界面](../../assets/workspace.webp)
```

文档互链也使用生成页面之间的相对路径，例如当前页面链接安装说明：

```markdown
[安装说明](../../guide/installation/)
```

不要直接链接源文件 `.md`。实际截图就绪后，可替换首页的 `WorkspacePreview.astro` 界面示意组件。

## 图标与预览组件

网站图标统一通过 `content/website/src/components/Icon.astro` 渲染，支持 `name`、`size` 和 `strokeWidth`。名称在 `content/website/src/lib/icons.ts` 中维护，文档 Frontmatter 与页面渲染都会校验名称。`WorkspaceIcon.astro` 仅提供工作台预览的默认尺寸和描边。

新增 Lucide 图标时，将名称加入 `workspaceIconNames`；网站构建会生成对应的 SVG symbol。自定义图标由 `src/components/icons/` 中的纯 React 图标模块维护，网站构建直接渲染这些模块。新增自定义模块时，同步更新 `content/website/scripts/prepare-assets.mjs` 的模块映射。图谱连线和缩略图等内容图形仍由场景组件维护。

四种工作台预览保留独立布局和动画。重复的快捷工具通过 `PreviewTools.astro` 复用，支持 `size` 和可选的 `icons` 列表；窗口控制通过 `PreviewWindowControls.astro` 复用，支持 `size`。这两个组件只输出图标，由调用处管理容器、间距和响应式布局，避免引入场景开关。

正文排版集中在 `styles/prose.css`，站点主题和基础布局在 `styles/global.css`。首页工作台通过组件导入 `styles/preview.css`；搜索弹窗的结构、交互和样式由 `SearchDialog.astro` 管理。其他预览的布局和动画样式继续放在各自组件中。

## GitHub Pages

在仓库 Settings → Pages → Build and deployment，将 Source 设置为 **GitHub Actions**。向 `master` 推送网站或文档修改后自动构建部署，PR 仅运行构建检查，也可以在 Actions 中手动运行工作流。

默认站点为 `https://git-hub-cc.github.io/NexusDesk/`。工作流需要 `pages: write` 和 `id-token: write` 权限，并使用 `github-pages` 环境。

若更换仓库或使用自定义域名，在构建环境中设置 `SITE_URL` 和 `BASE_PATH`。例如根域名部署使用 `BASE_PATH=/`。自定义域名还需配置 Pages 域名及 DNS。

构建产物位于 `content/website/dist/`，不提交到仓库。
