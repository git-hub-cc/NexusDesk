---
title: 开发与构建
description: 配置 React、Vite 和 Tauri 开发环境，构建桌面应用。
group: 开发与维护
order: 1
icon: code
---

## 准备环境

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

Clippy 检查 Rust 工作区的所有目标和特性，包括测试目标。`npm run cargo`、开发、Clippy、Rust 测试和打包脚本都读取 `rust-toolchain.toml`，通过 rustup 定位工具链，并将其 `bin` 目录放在子进程 PATH 首位。用 `npm run cargo -- --version` 可核对项目使用的 Cargo 版本。编译缓存统一放在 `src-tauri/target/rust-1.100.1`，与系统其他版本的缓存隔离；打包脚本也从该目录读取安装程序。项目工具链已声明 `clippy` 组件；已有 Rust 环境缺少组件时运行 `rustup component add clippy --toolchain 1.100.1`。首次检查需要编译依赖，并需要 Tauri 的系统依赖。Clippy 默认报告警告，若需将警告作为失败处理，可运行 `npm run lint:rust -- -- -D warnings`。

类型、构建、格式和回归测试分别运行：

```powershell
npm run build
npm run cargo -- fmt --manifest-path src-tauri/Cargo.toml --check
npm test
npm run test:rust
```

### 清理 Rust 构建缓存

结束构建和开发会话后，可在项目根目录运行以下命令。预览会列出目录和文件大小，执行时会保留当前工具链的缓存。

```powershell
npm run clean:rust
npm run clean:rust -- --apply
```

默认选择其他 Rust 版本的缓存。清理 Cargo 默认目录或临时验证目录时，传入 `src-tauri/target` 下的目录名。请先归档需要保留的安装包。清理后再次使用对应的构建目录时会重新编译。

```powershell
npm run clean:rust -- debug release
npm run clean:rust -- --apply debug release
```

### Windows 打包

运行 `npm run package:windows` 会生成基础版、模型版和联机安装版，输出到 `release` 目录。也可以单独构建各版。

| 版本 | 单独构建命令 | 安装包后缀 |
| --- | --- | --- |
| 基础版 | `npm run package:windows-base` | `-base.exe` |
| 模型版 | `npm run package:windows-models` | `-models.exe` |
| 联机安装版 | `npm run package:windows-online` | `-online.exe` |
| 完整版 | `npm run package:windows-full` | `-full.exe` |

基础版首次使用语音或文字识别时下载模型。其他三个包内置 OCR 和 STT 模型，打包时缺少 STT 模型会从 Hugging Face 下载。联机安装版在安装主程序后通过 WinGet 安装 ADB、scrcpy、FFmpeg、yt-dlp、Git、LibreOffice 和 Codex CLI。失败项可在软件管理页重试，日志位于 `%TEMP%/NexusDesk-online-software.log`。

#### 完整版软件准备

打包前，将 Windows x64 的完整可移动发行目录放入 `src-tauri/resources/software/`，保持以下布局（DLL、支持文件和许可证也必须保留，不能仅复制 exe）：

| 目录 | 必须存在的入口文件 |
| --- | --- |
| `adb/` | `adb.exe`、`AdbWinApi.dll`、`AdbWinUsbApi.dll` |
| `scrcpy/` | `scrcpy.exe`、`scrcpy-server`（版本需为 5.0.0 或更高） |
| `ffmpeg/bin/` | `ffmpeg.exe`、`ffprobe.exe` |
| `yt-dlp/` | `yt-dlp.exe` |
| `git/` | `cmd/git.exe`（完整 PortableGit 目录） |
| `libreoffice/` | 一个官方 x64 `.msi` 安装包（无需解压后的目录） |
| `codex/` | 官方 Windows x64 `codex-package-*.tar.zst` 的完整解压目录，保留 `bin/codex.exe`、`codex-path/`、`codex-resources/`、`codex-package.json` 和该版本的 `LICENSE`、`NOTICE` |

`libreoffice/` 还必须包含且仅包含一个官方 x64 `.msi` 安装包。脚本检查入口文件，将 LibreOffice MSI 和其他六个软件的 ZIP 包嵌入安装程序。生成的中间文件位于 `src-tauri/resources/full-installers/`。本地打包默认使用已准备的软件，请保留许可证。也可在安装了 7-Zip 且 `7z` 可通过 PATH 调用的 Windows 环境中，先运行 `node scripts/download-full-software.mjs --resolve`，再运行 `node scripts/download-full-software.mjs` 自动准备软件。

完整版通过文件和系统路径检查已有工具，从随包 MSI 静默安装缺失的 LibreOffice，并将其他缺失工具部署到应用的 `software/` 目录。软件管理页将其中的工具显示为“随包软件”，应用启动时将这些目录加入自身及子进程的 PATH。安装失败会中止安装，日志保存在 `%TEMP%/NexusDesk-full-software.log`，LibreOffice 安装日志为同目录的 `NexusDesk-LibreOffice.log`。系统安装的 LibreOffice 在卸载 NexusDesk 时保留。Rust、Python 和 Node.js 仍按需安装。

Full 版安装和升级时校验并部署完整 Codex 包，保留系统安装的 Codex 和用户登录配置。NexusDesk 的普通终端可以运行 `codex`。应用内 Codex 默认使用随包版本，可在软件管理页查看版本或切换为系统版本，也可在终端配置中指定自定义可执行文件路径。

四种安装包统一使用 `NexusDesk` 应用名称与卸载注册信息。基础版覆盖安装时移除安装目录内的随包模型。检测到旧版 `NexusDesk-full` 或 `NexusDesk-stt` 时，安装阶段会先卸载旧主程序；没有普通版安装目录时优先沿用旧目录，保留其中的随包软件。迁移失败会中止安装。

### GitHub 自动发布

推送到 `master` 后，GitHub Actions 会比较本次推送前后 `package.json` 的版本号。版本未变化或对应 `v版本号` Release 已存在时跳过；版本变化时构建四种 Windows x64 安装包，全部构建成功后创建 Release 并自动生成更新说明。

新增版本先在 Windows runner 验证基础版静默安装、与模型版切换和卸载。首次上架使用 `wingetcreate new` 加上对应 Release 的 `NexusDesk-版本号-base.exe` 下载地址，核对包标识 `git-hub-cc.NexusDesk`、发布者 `git-hub-cc`、x64 架构、machine 安装范围和 nullsoft 安装类型，验证清单并提交微软仓库。首次清单合并后，在 GitHub Actions secrets 配置具有 `public_repo` 权限的 `WINGET_TOKEN`，并在 Actions variables 设置 `WINGET_ENABLED=true`。后续 Release 创建成功后，固定 commit 的 `winget-releaser` 自动提交基础版更新 PR。未启用时跳过该任务；启用后缺少令牌或提交失败将使该任务失败，已创建的 Release 会保留。PR 仍需通过 WinGet 仓库验证和审核后才会同步给用户。

安装包发布者从 `user` 调整为 `git-hub-cc`，安装位置和语言设置仍使用旧的 `Software\user` 注册表路径，以兼容既有普通版及早期模型版、完整版的安装目录。卸载信息中的 Publisher 使用新的发布者。

流水线自动读取固定 commit 快照中的 WinGet 清单，选择最新正式版本的 Windows x64 软件包；Git 则从 Git for Windows 的最新正式 Release 选择 PortableGit。Codex 使用下载脚本中固定的官方发行版本及 SHA256。构建时校验哈希后解压，软件目录不会提交到仓库。上游缺少兼容格式或校验值时构建失败。缓存按实际打包软件的 SHA256 组合区分，缓存命中仍验证文件哈希。

每次解析生成 `release/software-lock.json`，记录实际版本、下载地址、SHA256、清单 commit 和来源，作为 Actions 的 `software-provenance` artifact 保存。该记录用于追溯构建内容，不提交到源码；手动补发时会重新解析当前软件版本。完整版仍受软件压缩包总量 1400 MiB 的限制。

为已有 Release 补充附件时，在 Actions 的 `Release Windows application` 中选择 `Run workflow`，在 `tag` 中填写已有版本标签（如 `v0.1.11`）。流水线使用所选标签的应用源码和当前工作流版本的下载工具，构建该标签支持的安装包，只上传缺失附件。对应标签和 Release 必须已存在。

发布正式版本时，请同步更新 `package.json`、`package-lock.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 和 `src-tauri/Cargo.lock` 中的项目版本，再推送到 `master`。自动发布支持 `x.y.z` 格式；首次创建分支的推送没有旧版本可比较，会跳过发布。仅修改其他代码不会创建 Release。

工作流使用仓库自带的 `GITHUB_TOKEN`，无需额外配置个人 Token。构建需要访问 npm、Cargo、GitHub 和 Hugging Face。失败后可在 Actions 中重新运行该次工作流；安装包也会作为 Actions artifact 保留。发布配置位于 `.github/workflows/release.yml`。
