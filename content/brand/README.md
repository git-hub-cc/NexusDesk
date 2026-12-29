# NexusDesk 宣传视频

本项目使用 Remotion 制作宣传视频。以下命令适用于 Windows PowerShell，需要先安装 Node.js 和 npm。

## 使用 GPU 快速生成视频

在 `content/brand` 目录首次使用新版脚本时，先运行 `npm ci` 安装依赖。之后直接运行以下命令。

```powershell
npm run render:gpu
```

输出为 `out/nexusdesk-promo-gpu.mp4`，原版导出文件会保留。指定其他文件名可运行 `npm run render:gpu -- out/demo.mp4`。

快速导出使用本机 Microsoft Edge 的实验性 Canvas HTML 绘制功能合成 Remotion Player 画面，直接把 Canvas 帧交给 WebCodecs，优先使用 H.264 硬件编码。需要支持该功能的 Edge 和显卡驱动，本机通过测试的版本为 Edge 159。浏览器内部的显存复制和格式转换由驱动及浏览器决定。

此命令适用于当前无音轨的 Promo 动画，按 1920 × 1080、30 fps、600 帧导出。更改合成参数时请同步更新 `src/encode.jsx`。如需音轨或遇到浏览器兼容问题，使用下方常规命令。

## 在 NexusDesk 中剪辑和导出

先运行 `npm ci`，并确认系统能从 PATH 调用 `ffmpeg` 和 `ffprobe`。打开项目的 `package.json`，进入 Remotion 编辑器并启动预览。首次启动会执行本地项目代码，请仅打开可信项目。

从文件树将音频拖到音轨，将图片或视频拖到视频轨。项目 `public` 以外的素材会复制到该目录，撤销剪辑会保留已复制的文件。双击片段编辑属性，数字输入框按回车或移开焦点生效。剪辑记录保存在 `nexus.remotion.json`。

选择「导出 MP4」可指定起止帧（从 0 开始，含结束帧）、尺寸、帧率和音视频码率。时间轴长度由最后一个片段的结束位置决定。默认由 Edge GPU 编码，无法使用时切换到 Edge 逐帧截图和 FFmpeg 软件编码。改变尺寸或帧率会增加 FFmpeg 转码步骤。导出会复制 public 目录，请留足临时磁盘空间。关闭标签后任务继续运行，重新打开同一时间轴可查看进度或取消，退出应用会中断任务。

快速导出混合时间轴的音频与视频原声。检测到组件内媒体时会尝试使用 Remotion 标准导出。含动态音频的项目建议直接选择标准导出，需安装匹配版本的 @remotion/bundler 和 @remotion/renderer。标准导出使用本地 Edge 或 Chrome，也可通过 REMOTION_BROWSER_EXECUTABLE 指定浏览器路径。

按 Ctrl 或 Shift 单击多选，拖动可跨同类型轨道移动，按住 Alt 暂停吸附。S 切换吸附，L 切换循环，F 全屏，Ctrl + 滚轮缩放时间轴。右键可复制、粘贴、分割、删除或替换素材。选中片段后拖动画面调整位置，拖动右下角缩放，双击文字直接编辑。隐藏画面和静音互相独立。

在品牌项目目录执行 `npm run studio:timeline` 可在 Studio 打开已保存的 NexusTimeline。原有 `npm run studio` 和 `npm run render:gpu` 仍使用原始宣传片。

## 使用 Remotion 常规导出

进入项目目录。如果已安装依赖，可跳过 `npm ci`。

```powershell
Set-Location -LiteralPath 'C:/Users/user/Desktop/NexusDesk/content/brand'
npm ci
npm run render
```

渲染完成后，视频保存在 `out/nexusdesk-promo.mp4`。修改源码后，在 `content/brand` 目录重新运行 `npm run render` 即可。如需保留旧版，请先将原视频改名。

## 在 NexusDesk 中打开原生项目

打开项目的 `package.json`，选择“原生 Remotion 预览”，确认信任项目后启动。该模式直接读取项目源码，不创建或修改 `nexus.remotion.json`。要编辑品牌多轨工程，请选择“打开 Remotion 时间轴”。

其他项目需安装 `esbuild`、与 `remotion` 同版本的 `@remotion/player` 和 `@babel/parser`。非常规入口可在 `scripts.studio` 中指定，例如 `remotion studio src/main.tsx`。

单击片段查看属性，双击片段或点击左侧行号打开源码。动态片段的范围为估算值，仅支持定位。写入数值属性会修改共用该组件的所有合成，可在源码编辑器中用 Ctrl+Z 撤销，并在 Git 面板查看差异。合成参数按 JSON 编辑，应用前会校验项目提供的 Schema，参数仅用于本次预览和导出。

## 预览视频

```powershell
npm run studio
```

在浏览器中打开 Remotion Studio，选择 `NexusDeskPromo` 查看效果。按 `Ctrl+C` 停止预览服务。

## 自定义输出文件名

`npm run render` 使用 `src/index.jsx` 作为入口。也可以直接调用 Remotion，指定新的输出路径。

```powershell
npx remotion render src/index.jsx NexusDeskPromo out/nexusdesk-promo-v2.mp4
```
