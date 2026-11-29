# NexusDesk

NexusDesk 是一个集成代码编辑、文件管理、浏览器、音乐、视频和本地语音识别功能的桌面工作台。项目基于 React、Vite 和 Tauri 构建。

## 项目官网与文档

官网使用 Astro 构建，源内容位于根目录 `docs/`，网站代码位于 `website/`。GitHub Pages 部署地址为 <https://git-hub-cc.github.io/NexusDesk/>（首次部署前需在仓库 Settings → Pages 中将发布源设为 GitHub Actions）。

使用 Node.js 26，在项目根目录运行：

```powershell
npm --prefix website ci
npm --prefix website run dev
```

构建并预览包含全文搜索的网站：

```powershell
npm --prefix website run build
npm --prefix website run preview
```

维护与部署说明见 [官网维护文档](docs/development/website.md)。

## 文本保存

本地文本编辑支持自动保存，并在写入前检查文件是否被其他窗口或程序修改。发生冲突时暂停该文件的自动保存，保留当前编辑内容；可在编辑区提示中查看差异、载入磁盘版本或确认覆盖保存。覆盖保存会按现有本地历史规则保留磁盘版本。载入磁盘版本会丢弃当前未保存的编辑，请先保留需要的内容。

本地文本通过同目录临时文件替换原文件，避免正常写入失败留下半个文件；文件被占用或没有写入权限时会保留编辑内容并提示失败。SFTP 远程文件继续使用原有保存流程。

## 文档预览

在文件树中打开文档，或将文件拖入窗口，即可进入只读预览：

- PDF：连续滚动、缩放和适合宽度；按需渲染可见页面，页码随滚动更新，也可通过上一页、下一页定位。
- Word / PowerPoint：支持 `.docx`、`.pptx`；旧版 `.doc`、`.ppt` 先转为新版格式，再转 PDF 预览。幻灯片以静态页面展示。
- Excel：支持 `.xlsx`；旧版 `.xls` 先转为 `.xlsx`。支持工作表切换、搜索和虚拟滚动，最多预览前 100,000 行、256 列，显示单元格已保存的值，不重新计算公式，也不还原图表及完整样式。

Office 转换需要安装 LibreOffice，可通过应用的软件管理安装，也支持系统安装和 Scoop 安装。自定义安装目录需将 `program` 目录加入 PATH，然后重启应用。PDF 和新版 Excel 的预览不依赖 LibreOffice。远程文档请先保存到本地再预览。

转换在本机执行，不修改原文件。结果存放在应用缓存目录的 `office-preview` 中，按文件路径、大小、修改时间及转换器版本信息复用；写入新缓存时清理超过七天的结果。转换串行执行，每次转换限时 120 秒；关闭或重新加载标签时取消尚未开始的排队任务，已开始的转换会完成并缓存。切换标签保留预览位置、缩放和表格筛选状态，后台 PDF 暂停页面渲染，正在加载的文档继续准备。加载失败时可重试或使用“本地打开”；加密文档请先在本地应用中解除密码保护。

## SQLite 数据库

主程序和数据库编辑器均使用普通 SQLite，仅支持未加密数据库。遇到加密数据库（如 SQLCipher）时，请先使用原工具导出未加密的 SQLite 副本，再在 NexusDesk 中打开该副本。应用不提供密码解锁；无法读取的文件会显示上述操作提示，并提示文件也可能格式不受支持或已损坏。

## 网络资源说明

部分功能依赖第三方网站或在线下载服务。网络可达性取决于所在地区、运营商、DNS、目标站点策略和临时服务状态；在中国大陆网络环境下，以下功能可能无法打开、搜索超时、下载失败或内容不完整：

| 功能 | 可能访问的服务 | 影响 |
| --- | --- | --- |
| 音乐页的在线搜索和歌曲下载 | 在线音乐搜索/播放接口及其音频、封面资源 | 搜索结果为空、播放失败或无法下载；已导入的本地音乐不受影响 |
| 导航和浏览器中的境外网站 | Google、YouTube、GitHub、Hugging Face、部分 AI 和视频站点 | 页面无法加载、登录失败或资源请求超时 |
| 视频下载 | 视频来源站点、`yt-dlp` 所需的站点接口 | 解析失败、下载速度慢或无法获取媒体 |
| GitHub 同步和远程 Git 操作 | GitHub API、GitHub 仓库地址 | 拉取、推送、同步或扩展下载可能失败 |

这些限制不是应用本身的离线功能故障。请先检查网络连接，再根据所在网络环境选择合适的代理或镜像，并遵守当地法律法规及相关网站的使用条款。

### 语音识别模型

语音识别使用本地 SenseVoice 模型。Windows 安装包分为内置模型版和轻量版：内置模型版安装后即可离线识别；轻量版会在首次使用时下载模型，成功后可离线识别。

在 Windows 开发环境中运行 `npm run package:windows`，会在 `release` 目录输出 `NexusDesk-x.x.x-no-stt.exe` 和 `NexusDesk-x.x.x-stt.exe`。运行 `npm run package:windows-no-stt-model` 可只生成不含 STT 内置模型的安装包。该版本仍可下载模型使用语音转文字。内置模型版打包前会从固定版本的 Hugging Face 仓库获取约 239 MB 的模型和词表，因此需要可访问该站点的网络。另可使用 `npm run package:windows-full` 生成包含模型和功能依赖软件的完整版本，准备方式见下文。

若轻量版自动下载失败，请：

1. 在可以访问 Hugging Face 的网络环境中重试首次下载。
2. 确认应用具有访问网络和写入用户数据目录的权限。
3. 将模型文件通过合规的网络或镜像获取后，按应用提示放置到模型目录，再重新打开语音识别。

模型下载过程中请保持网络稳定；不完整的下载文件需要删除后重新尝试。模型来源和版本由项目代码固定，修改来源时请同时检查许可证和文件完整性。

### 音乐和视频

- 在线音乐页需要访问远程搜索和音频服务。网络受限时，可以使用“导入音乐”将本地音频加入曲库，播放和歌单管理仍可用。
- 视频下载依赖目标站点和本机的下载工具。请优先使用自己拥有或获授权的内容，并注意站点的访问限制。
- 导航页会标记部分需要代理的站点；打开代理模式只会控制这些站点的显示，不会替用户提供代理服务。

## 开发

需要提前安装 Node.js 26.x、Rust（通过 rustup 管理）和 Tauri 的系统依赖。普通 SQLite 随应用编译，数据库功能不依赖 SQLCipher 或 OpenSSL。

在项目根目录安装依赖：

```powershell
npm install
```

启动桌面端开发环境，并打开指定项目目录：

```powershell
npm run tauri:dev -- -- -- --project "C:\Users\user\Desktop\Final-Debug"
```

可将 `--project` 后的路径替换为需要打开的项目目录。

### 代码检查

安装依赖后，在项目根目录运行：

```powershell
npm run lint
npm run lint:rust
```

ESLint 检查前端 TypeScript、React Hooks 和 JavaScript 脚本，忽略构建产物、测试夹具与 Rust 测试宿主。`npm run lint:fix` 可自动修复部分问题，会修改源文件。现有代码中的问题也会报告；错误会使命令返回非零退出码，Hooks 依赖提示作为警告显示。

Clippy 检查 Rust 工作区的所有目标和特性，包括测试目标。开发、Clippy、Rust 测试和打包脚本读取 `rust-toolchain.toml`，通过 rustup 定位工具链，并将对应的 Cargo、rustc 和 Clippy 放到子进程 PATH 首位。编译缓存统一放在 `src-tauri/target/rust-1.95.0`，与系统其他版本的缓存隔离；打包脚本也从该目录读取安装程序。项目工具链已声明 `clippy` 组件；已有 Rust 环境缺少组件时运行 `rustup component add clippy --toolchain 1.95.0`。首次检查需要编译依赖，并需要 Tauri 的系统依赖。Clippy 默认报告警告，若需将警告作为失败处理，可运行 `npm run lint:rust -- -- -D warnings`。

类型、构建、格式和回归测试分别运行：

```powershell
npm run build
cargo fmt --manifest-path src-tauri/Cargo.toml --check
npm test
npm run test:rust
```

### Windows 打包

生成标准安装包和内置语音识别模型的安装包，输出到 `release` 目录：

```powershell
npm run package:windows
```

仅生成不含内置语音识别模型的轻量安装包：

```powershell
npm run package:windows-no-stt-model
```

轻量版可在首次使用语音识别时下载模型；内置模型版的打包过程需要访问 Hugging Face 下载模型。

完整版本包含 STT 模型以及 ADB、scrcpy、FFmpeg、yt-dlp、Git、LibreOffice，运行以下命令输出 `release/NexusDesk-x.x.x-full.exe`：

```powershell
npm run package:windows-full
```

打包前，将 Windows x64 的完整可移动发行目录放入 `src-tauri/resources/software/`，保持以下布局（DLL、支持文件和许可证也必须保留，不能仅复制 exe）：

| 目录 | 必须存在的入口文件 |
| --- | --- |
| `adb/` | `adb.exe`、`AdbWinApi.dll`、`AdbWinUsbApi.dll` |
| `scrcpy/` | `scrcpy.exe`、`scrcpy-server`（版本需为 5.0.0 或更高） |
| `ffmpeg/bin/` | `ffmpeg.exe`、`ffprobe.exe` |
| `yt-dlp/` | `yt-dlp.exe` |
| `git/` | `cmd/git.exe`（完整 PortableGit 目录） |
| `libreoffice/` | 一个官方 x64 `.msi` 安装包（无需解压后的目录） |

`libreoffice/` 还必须包含且仅包含一个官方 x64 `.msi` 安装包。脚本检查入口文件，将 LibreOffice MSI 和其他五个软件的 ZIP 包嵌入安装程序，不再将完整解压目录交给 NSIS；生成的中间文件位于 `src-tauri/resources/full-installers/`。本地打包默认使用已准备的软件，请保留许可证。也可在安装了 7-Zip 且 `7z` 可通过 PATH 调用的 Windows 环境中，先运行 `node scripts/download-full-software.mjs --resolve`，再运行 `node scripts/download-full-software.mjs` 自动准备软件。

安装 full 版时需要可正常运行的 winget（Microsoft 应用安装程序）。安装器先检查已有随包软件入口，再用 `winget list --id ... --exact` 查询，已安装则跳过；缺失时从随包 MSI 静默安装 LibreOffice，其他软件部署到应用的 `software/` 目录。LibreOffice 安装后再次验证 winget 识别结果。便携软件由 NexusDesk 管理，不注册成 winget 软件；软件管理页会识别这些入口并显示“随包软件”，安装前也会复查，避免再次通过 winget 安装。卸载随包软件仅移除对应目录，权限不足时请求管理员权限；如果系统中还有同名 winget 软件，刷新后会显示它。应用启动时将这些目录加入自身及子进程的 PATH。winget 查询错误或安装失败会中止安装，日志保存在 `%TEMP%/NexusDesk-full-software.log`；LibreOffice 安装日志在同目录 `NexusDesk-LibreOffice.log`。winget 查询可能需要访问软件源，因此不保证完全离线安装。系统安装的 LibreOffice 在卸载 NexusDesk 时保留。Codex、Rust、Python 和 Node.js 仍按需安装。

三种安装包统一使用 `NexusDesk` 应用名称与卸载注册信息，包文件名仍区分 `no-stt`、`stt`、`full`。检测到旧版 `NexusDesk-full` 或 `NexusDesk-stt` 时，安装阶段会先卸载旧主程序；没有普通版安装目录时优先沿用旧目录，保留其中的随包软件。迁移失败会中止安装。

### GitHub 自动发布

推送到 `master` 后，GitHub Actions 会比较本次推送前后 `package.json` 的版本号。版本未变化或对应 `v版本号` Release 已存在时跳过；版本变化时构建 Windows x64 轻量版（`no-stt`）、内置语音模型版（`stt`）和包含外部软件的完整版（`full`），三个安装包全部构建成功后创建 Release 并自动生成更新说明。

流水线自动读取固定 commit 快照中的 WinGet 清单，选择最新正式版本的 Windows x64 软件包；Git 则从 Git for Windows 的最新正式 Release 选择 PortableGit。源码仅维护软件标识、来源服务和目录规则，不维护外部软件的版本或安装包下载地址。构建时解析地址和 SHA256，校验后解压，软件目录不会提交到仓库。上游缺少兼容格式或校验值时构建失败，不会退回未校验的下载。缓存按六种软件的 SHA256 组合区分；清单变化后重新解析，缓存命中仍验证文件哈希。

每次解析生成 `release/software-lock.json`，记录实际版本、下载地址、SHA256、清单 commit 和来源，作为 Actions 的 `software-provenance` artifact 保存。该记录用于追溯构建内容，不提交到源码；手动补发时会重新解析当前软件版本。完整版仍受软件压缩包总量 1400 MiB 的限制。

为已有 Release 补充附件时，在 Actions 的 `Release Windows application` 中选择 `Run workflow`，在 `tag` 中填写已有版本标签（如 `v0.1.11`）。流水线使用所选标签的应用源码和当前工作流版本的下载工具，构建三个版本，只上传 Release 中缺失的安装包，不覆盖已有附件。首次使用需先将新的工作流和下载工具推送到 GitHub，再从包含这些改动的分支运行。对应标签和 Release 必须已存在。

发布正式版本时，请同步更新 `package.json`、`package-lock.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 和 `src-tauri/Cargo.lock` 中的项目版本，再推送到 `master`。自动发布支持 `x.y.z` 格式；首次创建分支的推送没有旧版本可比较，会跳过发布。仅修改其他代码不会创建 Release。

工作流使用仓库自带的 `GITHUB_TOKEN`，无需额外配置个人 Token。构建需要访问 npm、Cargo、GitHub 和 Hugging Face。失败后可在 Actions 中重新运行该次工作流；安装包也会作为 Actions artifact 保留。发布配置位于 `.github/workflows/release.yml`。

### Windows 旧版本安装 WinGet

Windows 10 及更早版本的 Windows 可能未预装 `winget`。如果开发脚本或依赖安装提示找不到 `winget`，可以在 **PowerShell（建议以管理员身份运行）** 中执行以下脚本。脚本会从 Microsoft、NuGet 和 GitHub 下载 WinGet 及其依赖，因此同样受网络限制影响。

```powershell
# 1. 建立临时工作目录
$workDir = "$env:TEMP\winget_install"
if (Test-Path $workDir) { Remove-Item -Path $workDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $workDir | Out-Null

# 2. 下载所有必需组件
Write-Host "正在下载 VC++ 运行库..." -ForegroundColor Green
Invoke-WebRequest -Uri "https://aka.ms/Microsoft.VCLibs.x64.14.00.Desktop.appx" -OutFile "$workDir\VCLibs.appx"

Write-Host "正在从 NuGet 下载 Microsoft.UI.Xaml 依赖..." -ForegroundColor Green
Invoke-WebRequest -Uri "https://www.nuget.org/api/v2/package/Microsoft.UI.Xaml/2.8.6" -OutFile "$workDir\xaml.zip"
Expand-Archive -Path "$workDir\xaml.zip" -DestinationPath "$workDir\xaml_extracted" -Force

Write-Host "正在下载 WinGet 主程序包..." -ForegroundColor Green
Invoke-WebRequest -Uri "https://github.com/microsoft/winget-cli/releases/download/v1.7.11261/Microsoft.DesktopAppInstaller_8wekyb3d8bbwe.msixbundle" -OutFile "$workDir\WinGet.msixbundle"

# 3. 按依赖顺序依次安装
Write-Host "正在安装 VC++ 运行库..." -ForegroundColor Yellow
Add-AppxPackage -Path "$workDir\VCLibs.appx"

Write-Host "正在安装 UI.Xaml 依赖框架..." -ForegroundColor Yellow
Add-AppxPackage -Path "$workDir\xaml_extracted\tools\AppX\x64\Release\Microsoft.UI.Xaml.2.8.appx"

Write-Host "正在安装 WinGet 主程序..." -ForegroundColor Yellow
Add-AppxPackage -Path "$workDir\WinGet.msixbundle"

# 4. 清理临时文件
Remove-Item -Path $workDir -Recurse -Force
Write-Host "WinGet 安装全部完成！" -ForegroundColor Green
```

执行前请确认系统为 64 位 Windows，并确保 PowerShell 能够访问上述下载地址。若 `Add-AppxPackage` 报依赖、签名或权限错误，请先安装系统更新并确认使用了与系统架构匹配的安装包；也可以从 Microsoft Store 或微软官方 WinGet 发布页安装最新版。不要从不可信来源替换这些安装包。

### WinGet 使用国内镜像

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

## 隐私与数据

语音识别在本地运行，录音和识别结果不会因识别流程自动上传到云端；但浏览器、音乐、视频、Git 和导航功能会按目标服务的规则发起网络请求。使用 GitHub Token、代理或其他凭据时，请只在可信环境中保存，并避免将凭据提交到项目文件或日志中。


## 终端无法使用已安装软件
```powershell
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
```

## winget只有一个软件源还无法自动安装
```powershell
winget source remove --name msstore
```

## 语音功能无法使用
```powershell
Set-Service -Name camsvc -StartupType Manual
```

## 工作区监听与文档索引

文件监听和文档索引默认跳过 Git 忽略路径，以及 `target`、`node_modules`、`dist` 目录。已被 Git 跟踪的文件继续处理；忽略目录仍可手动展开、刷新，已打开文件每两秒检查一次外部修改。

可以在仓库根目录（非 Git 项目则为项目根目录）创建 `.nexus/watch.json` 覆盖默认策略，修改后自动生效：

```json
{
  "excludeDirectories": ["target", "node_modules", "dist"],
  "includeIgnored": false
}
```

`excludeDirectories` 按目录名称匹配，配置的数组替换默认值；`includeIgnored` 控制是否纳入 Git 忽略路径。需要纳入某个构建目录时，应同时从排除列表移除它，并按需启用 `includeIgnored`。重新打开项目会应用新的索引范围，外部忽略规则变化也会触发索引校准。


