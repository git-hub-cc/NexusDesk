# NexusDesk 测试计划
## 环境与准备

1. 在仓库根目录执行 `git status --short`，记录已有改动。测试后再次检查，识别测试产生的文件。
2. 读取 `package.json`、`rust-toolchain.toml` 和本次改动涉及的源码，确认当前命令与工具链。本文按 Node.js 26.x、Rust 1.95.0 编写，后续以仓库声明为准。
3. 检查 `node --version`、`npm --version`。涉及 Rust 时检查 `rustup show`，并具备 Windows C++ 构建工具、Windows SDK 和 Tauri 所需的 WebView2 环境。
4. 根目录依赖缺失时执行 `npm ci`。官网依赖按 `docs/development/website.md` 准备。依赖下载失败时记录错误和网络条件。
5. 桌面验收使用独立临时项目，准备中文及含空格路径、文本、Markdown 和当前模块需要的样例文件。Git 操作使用临时仓库，数据库使用样例副本。

## 执行范围

| 模式 | 执行内容 | 完成条件 |
| --- | --- | --- |
| 快速回归 | 根目录 ESLint、前端构建、本次改动对应的 Node 测试 | 所选命令结束且退出码为 0 |
| 标准回归 | 根目录 ESLint、前端构建、全部 Node 测试、Rust 格式检查、Clippy、Rust 测试 | 六项均有结果，并补充相关桌面验收 |
| 模块回归 | 快速回归，加下表中的相关测试；涉及 Rust 时增加 Rust 三项检查 | 相关模块及其调用链均完成验证 |
| 发布验收 | 标准回归，加安装、升级、重启恢复、卸载和目标安装包验证 | 在目标 Windows 环境完成并保留证据 |

前端改动执行 `npm run build` 和 `npm run lint`。Rust 改动执行格式检查和 `npm run lint:rust`。仅文档改动检查内容、路径和命令是否与仓库一致；涉及官网时增加官网构建。

## 自动化命令与日志

以下代码可在根目录的 PowerShell 5.1 会话直接执行。每次执行创建独立的临时日志目录，以无 BOM UTF-8 保存输出与结果。六项检查顺序运行，一项失败后继续收集其他检查结果。首次 Rust 编译可能耗时较长，执行代理需持续等待进程完成。

```powershell
Set-Location -LiteralPath 'C:\Users\user\Desktop\NexusDesk'
$testRoot = (Get-Location).Path
$testEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $testEncoding
$OutputEncoding = $testEncoding
$testRunName = 'NexusDesk-tests-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N')
$testLogDir = Join-Path ([System.IO.Path]::GetTempPath()) $testRunName
[System.IO.Directory]::CreateDirectory($testLogDir) | Out-Null

function Invoke-TestStep {
    param(
        [string]$Name,
        [string]$Command,
        [string[]]$CommandArgs
    )
    $testLogPath = Join-Path $testLogDir ($Name + '.log')
    $testWriter = [System.IO.StreamWriter]::new($testLogPath, $false, $testEncoding)
    $testStart = Get-Date
    $testExitCode = 1
    try {
        $testWriter.WriteLine('Command: ' + $Command + ' ' + ($CommandArgs -join ' '))
        & $Command @CommandArgs 2>&1 | Out-String -Stream | ForEach-Object {
            $testWriter.WriteLine($_)
            Write-Host $_
        }
        $testExitCode = $LASTEXITCODE
        if ($null -eq $testExitCode) { $testExitCode = 1 }
    } catch {
        $testWriter.WriteLine($_.ToString())
        Write-Host $_
    } finally {
        $testWriter.Dispose()
    }
    [PSCustomObject]@{
        Name = $Name
        ExitCode = $testExitCode
        Seconds = [Math]::Round(((Get-Date) - $testStart).TotalSeconds, 1)
        Log = $testLogPath
    }
}

$testResults = @()
$testResults += Invoke-TestStep -Name 'eslint' -Command 'npm.cmd' -CommandArgs @('run', 'lint')
$testResults += Invoke-TestStep -Name 'build' -Command 'npm.cmd' -CommandArgs @('run', 'build')
$testResults += Invoke-TestStep -Name 'node-tests' -Command 'npm.cmd' -CommandArgs @('test')
$testToolchain = ((rustup show active-toolchain) -split '\s+')[0]
$testResults += Invoke-TestStep -Name 'rust-format' -Command 'rustup' -CommandArgs @('run', $testToolchain, 'cargo', 'fmt', '--manifest-path', 'src-tauri/Cargo.toml', '--check')
$testResults += Invoke-TestStep -Name 'clippy' -Command 'npm.cmd' -CommandArgs @('run', 'lint:rust')
$testResults += Invoke-TestStep -Name 'rust-tests' -Command 'npm.cmd' -CommandArgs @('run', 'test:rust')
$testSummary = $testResults | ConvertTo-Json -Depth 3
[System.IO.File]::WriteAllText((Join-Path $testLogDir 'summary.json'), $testSummary, $testEncoding)
$testResults | Format-Table -AutoSize
Write-Host ('Logs: ' + $testLogDir)
```

快速回归保留前三项调用，并将 `node-tests` 的参数替换为选定文件，例如 `@('test', '--', 'tests/workspaceSave.test.mjs', 'tests/saveShortcut.test.mjs')`。在自动化进程中根据 `summary.json` 中全部退出码判定结果，失败项汇总后返回非零状态。

### 单项调用

```powershell
# Node 定向回归，参数使用真实文件路径
npm test -- tests/workspaceSave.test.mjs tests/workspaceWatcher.test.mjs

# Rust 测试名称过滤，关键字先从测试源码确认
npm run test:rust -- --list
npm run test:rust -- <测试名称关键字>

# 桌面验收退出后，使用本机 LibreOffice 补测旧版 Office 文档转换
npm run test:libreoffice

# 官网构建，包含类型检查、静态页面、搜索索引和链接检查
npm --prefix website run build
```

`<测试名称关键字>` 是待替换占位符。Rust 测试入口会生成测试宿主并注入测试映射，执行时使用项目的 `test:rust` 脚本。Clippy 脚本负责项目工具链和缓存配置。默认 Clippy 警告单独记录，退出码按脚本原有行为判定。

顺序执行 Rust 自动化、桌面验收和 LibreOffice 补测。关闭本次 `tauri:dev` 启动的窗口并等命令结束，再执行 LibreOffice 补测。需要记录结果时，在同一日志目录调用 `Invoke-TestStep -Name 'libreoffice' -Command 'npm.cmd' -CommandArgs @('run', 'test:libreoffice')`。

## 模块选择

表中的前缀用于定位文件。AI 应先列出匹配文件，再将实际文件路径传给 `npm test --`，可用 `Get-ChildItem -LiteralPath tests -File | Where-Object { $_.Name -match '^(workspace|saveShortcut)' }` 获取文件列表。共享状态、路径、持久化或跨模块接口改动执行全部 Node 测试。

| 改动模块 | `tests/` 中的文件名前缀 | 重点验证 |
| --- | --- | --- |
| 工作区、保存、文件树 | workspace、saveShortcut、fileOperationHistory、fileTree、localHistory、tree、logicalTree、linkDirectory、paths、recentProjects | 保存队列、外部变更冲突、撤销恢复、中文路径、切换项目 |
| 编辑器与预览 | editor、expandSelection、formatCode、qmlHighlight、markdown、wikiLink、document、pdfPreview、imagePreview、spreadsheetPreview | 分屏、光标定位、格式化、链接跳转、预览错误反馈 |
| Git | git、cloneProject、codexCommitMessage | 暂存、差异、冲突、提交、撤销、工作区与索引一致性 |
| 浏览器 | browser、codex-bound-browser、codexBrowserLaunch | 导航、标签生命周期、布局、下载、链接与会话恢复 |
| 聊天、Codex | chat、codex | 输入发送、Markdown、滚动、配置、导出与启动 |
| 终端、远程 | terminal、remoteWorkspace | 工作目录、输入焦点、历史记录、链接、断线与重连 |
| 媒体、语音 | music、gdMusic、video、speech、douyinResolver | 播放进度、快捷键、歌词、麦克风权限与识别结束 |
| Android | android | 连接、镜像窗口、文件传输、关闭与资源释放 |
| HTTP、网络 | http、curlToHttp、network | 请求转换、响应预览、流式内容、消息与错误展示 |
| 设置、窗口、导航 | globalSettings、settingsOverlay、persistentState、uiPersistence、windowStartup、applicationRestart、bottomPanel、focusPolicy、nativeMenu、navigation、graph、searchHighlight、sharedObservers、virtualList | 配置持久化、焦点、启动、重启、定位与大列表 |
| 工具链、安装与日志 | rustToolchain、fullSoftwareInstaller、downloadFullSoftware、logging | 工具链选择、软件检测、安装失败反馈与日志 |

Rust 对应测试位于 `src-tauri/tests/`，包含文件读取、数据库、Git、浏览器原生能力以及 `unit/` 等测试，映射见 `src-tauri/tests/host.json`。数据库改动同时执行 Rust 测试和桌面数据库验收。

## 桌面端验收

以 `npm run tauri:dev` 启动真实桌面应用。需要浏览器页面检查时可运行 `npm run dev`，通过终端显示的 URL 访问。原生文件系统、终端、嵌入浏览器、设备和窗口能力需在 Tauri 环境验收。Node 测试中存在源码分析和替换边界的测试，桌面运行结果需单独记录。

| 编号 | 操作 | 预期结果 |
| --- | --- | --- |
| UI-01 | 启动应用，打开临时项目，再关闭并重新打开应用 | 主窗口可交互，项目及已保存的布局按设置恢复 |
| UI-02 | 新建中文及含空格文件，编辑保存，关闭后重新打开 | 内容与磁盘一致，保存状态正确 |
| UI-03 | 编辑同一文件后通过外部程序修改磁盘内容，再触发保存并选择载入磁盘版本 | 冲突时编辑器保留未保存内容，磁盘保留外部写入内容。确认载入后，编辑器内容与磁盘一致 |
| UI-04 | 打开两个文件、左右分屏、切换标签、执行搜索与定位 | 内容、光标、焦点及目标位置正确，输入作用于当前区域 |
| UI-05 | 在临时项目中新建、重命名、移动、删除文件，执行支持的撤销操作 | 文件树、编辑标签和磁盘状态一致，撤销恢复内容正确 |
| UI-06 | 在临时 Git 仓库修改、暂存、查看差异、提交并刷新状态 | 界面状态与命令行 Git 查询一致，提交包含选定内容 |
| UI-07 | 打开终端执行 `Get-Location`，切换项目、关闭终端后重开 | 工作目录及进程生命周期符合当前配置，输入与快捷键正常 |
| UI-08 | 浏览器打开页面、新建标签、前进后退、关闭并恢复工作区 | 地址、标题、活动标签、布局和加载状态正确 |
| UI-09 | 打开当前改动涉及的文档或媒体样例，执行主要交互，再打开损坏样例 | 正常文件可用，异常有可理解的反馈，界面保持可操作 |
| UI-10 | 修改设置并重启，切换项目，再打开相应模块 | 设置按其作用范围生效并持久化 |
| UI-11 | 在样例数据库执行查询、编辑并保存，关闭重开，再尝试无效 SQL | 成功操作可查询确认，错误有反馈，连接可继续使用 |
| UI-12 | 按改动涉及的功能连接 Android、远程服务、语音模型或 AI 服务，完成一次操作并断开重连 | 成功路径、失败反馈、取消和资源释放均符合界面操作结果 |

标准回归执行 UI-01 至 UI-05，并执行改动涉及的其他项目。外部服务、账号、设备、模型和 GUI 自动化能力缺失时记录 BLOCKED。发布验收补充目标安装包的首次安装、覆盖升级、启动、旧数据读取、卸载结果，并记录安装包版本和测试系统版本。

### 自动执行 UI-03

在仓库根目录的 PowerShell 会话创建临时项目，再通过独立的本机 WebView2 调试端口启动桌面应用。示例端口为 19473，占用时为两条命令选用同一个可用端口。

```powershell
$desktopRun = Join-Path ([IO.Path]::GetTempPath()) ('NexusDesk-desktop-' + [Guid]::NewGuid().ToString('N'))
$desktopProject = Join-Path $desktopRun '桌面 回归项目'
[void][IO.Directory]::CreateDirectory($desktopProject)
[IO.File]::WriteAllText((Join-Path $desktopProject '桌面 回归夹具.txt'), 'NexusDesk desktop regression fixture', (New-Object Text.UTF8Encoding($false)))
$desktopPreviousBrowserArguments = $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
try {
    Write-Host $desktopProject
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=19473 --remote-debugging-address=127.0.0.1'
    npm run tauri:dev -- --no-watch -- -- --project $desktopProject
} finally {
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $desktopPreviousBrowserArguments
}
```

窗口打开后，在另一个仓库根目录的 PowerShell 会话执行 `npm run test:desktop -- '<上一步输出的临时项目路径>' 19473`。脚本通过项目按钮的无障碍名称定位展开标题和紧凑徽标，在原生菜单 WebView 中创建冲突测试文件，并校验编辑缓冲区与磁盘内容。临时项目保留新建文件供复核。完成后关闭测试窗口并等开发命令退出。

### Windows 原生拖放验收

发布验收时，在 UI-05 的临时项目中新建文本文件和目标文件夹。打开文本文件，在物理文件树按住鼠标左键把它拖入目标文件夹。展开目标文件夹，核对文件树、打开的标签、源路径和目标路径上的磁盘状态。将焦点移回文件树，按 `Ctrl+Z`，核对原路径及文件内容恢复。记录 Windows 版本及实际结果。仅向 WebView 派发投放事件时，记录 Windows 原生拖放为待验证。

## 结果判定与报告

- `PASS` 表示命令退出码为 0，或交互步骤的预期结果全部满足。警告另行列出。
- `FAIL` 表示命令返回非零退出码或观察到与预期不符的行为。报告中以 **验证失败** 明确标记，附失败用例、日志路径与复现步骤。
- `BLOCKED` 表示执行所需条件缺失，说明具体依赖和已执行到的位置。
- `SKIP` 表示该项属于本次范围之外，写明选择依据。
- 失败后先保存原始证据。若任务授权修复，修复后重跑失败项及受影响回归，保留两次结果。运行中的任务持续跟进，直到完成或遇到明确阻塞。
- 完成后检查 `git status --short`，报告新增或修改的文件与残留进程。停止本次测试启动的进程时确认进程归属。

```markdown
## 测试结果

- 测试范围与依据
- 代码版本、已有工作区改动及运行环境
- 总体状态 PASS / FAIL / BLOCKED

| 检查项或用例编号 | 命令或操作 | 状态 | 退出码 | 日志或截图 |
| --- | --- | --- | --- | --- |

### 失败与阻塞

逐项记录实际结果、预期结果、复现步骤和缺少的执行条件。

### 警告与待验证项

列出警告、SKIP 项及依据、修复后的重跑结果、测试产生的文件和残留进程。
```
