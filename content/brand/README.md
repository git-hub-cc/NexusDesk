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

## 使用 Remotion 常规导出

进入项目目录。如果已安装依赖，可跳过 `npm ci`。

```powershell
Set-Location -LiteralPath 'C:/Users/user/Desktop/NexusDesk/content/brand'
npm ci
npm run render
```

渲染完成后，视频保存在 `out/nexusdesk-promo.mp4`。修改源码后，在 `content/brand` 目录重新运行 `npm run render` 即可。如需保留旧版，请先将原视频改名。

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
