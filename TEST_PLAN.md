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
| 标准回归 | 根目录 ESLint、前端构建、全部 Node 测试、Rust 格式检查、Clippy、Rust 测试 | 六项均有结果，并补充相关桌面验收及 CLI-01、CLI-02 |
| 模块回归 | 快速回归，加下表中的相关测试；涉及 Rust 时增加 Rust 三项检查；涉及 CLI 时执行受影响的 CLI 用例 | 相关模块及其调用链均完成验证 |
| 发布验收 | 标准回归，加安装、升级、重启恢复、卸载和目标安装包验证，并用安装后的程序执行 CLI 验收 | 在目标 Windows 环境完成并保留证据 |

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
    $testWriter.AutoFlush = $true
    $testStart = Get-Date
    $testExitCode = 1
    try {
        $testWriter.WriteLine('Command: ' + $Command + ' ' + ($CommandArgs -join ' '))
        & $Command @CommandArgs 2>&1 | ForEach-Object {
            $testLine = if ($_ -is [System.Management.Automation.ErrorRecord] -and
                $_.FullyQualifiedErrorId -in @('NativeCommandError', 'NativeCommandErrorMessage')) {
                $_.Exception.Message
            } else {
                $_.ToString()
            }
            $testWriter.WriteLine($testLine)
            Write-Host $testLine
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

PowerShell 5.1 会将部分原生命令的标准错误包装为 `NativeCommandError`。日志记录其中的消息正文。对于 Cargo，`Compiling` 和 `Finished` 等进度也会写入标准错误，仍按命令退出码判定结果，并另行记录实际的警告。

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

### Sherpa-ONNX 模型补测

升级 Sherpa-ONNX 或其运行库时，使用本地 SenseVoice 模型和一段有预期文字的语音样例。测试会验证两次识别以及取消检查。有桌面会话时，同时用 CLI 提交转写并等待同一任务 ID 完成，核对 `data.result.text`。

将下列路径替换为实际文件。`NEXUSDESK_STT_MODEL` 指向同时含 `model.int8.onnx` 和 `tokens.txt` 的目录。样例转换需要本机 `ffmpeg`，输出格式为 16 kHz 单声道小端 float32。`NEXUSDESK_STT_EXPECT` 可设置要匹配的文字片段。

```powershell
$env:NEXUSDESK_STT_MODEL = 'C:/测试样例/SenseVoice 模型'
$env:NEXUSDESK_STT_AUDIO = 'C:/测试样例/语音 回归.f32'
$env:NEXUSDESK_STT_EXPECT = 'hello world'
ffmpeg -nostdin -hide_banner -loglevel error -i 'C:/测试样例/语音 回归.wav' -ac 1 -ar 16000 -f f32le $env:NEXUSDESK_STT_AUDIO
if ($LASTEXITCODE -ne 0) { throw '语音样例转换失败' }
npm run test:rust -- --lib hardware_transcription -- --ignored
```

第一个 `--` 将参数传给 `test:rust`，第二个 `--` 将 `--ignored` 传给 Rust 测试程序。使用日志函数时传入 `@('run', 'test:rust', '--', '--lib', 'hardware_transcription', '--', '--ignored')`。报告记录匹配结果及测试退出码。模型或样例缺失时记录 `BLOCKED`。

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
| CLI | 涉及播放器或媒体界面时选择 music、video 相关测试 | CLI Rust 测试和命令行验收，重点覆盖参数、输出、任务与桌面会话 |
| Android | android | 连接、镜像窗口、文件传输、关闭与资源释放 |
| HTTP、网络 | http、curlToHttp、network | 请求转换、响应预览、流式内容、消息与错误展示 |
| 设置、窗口、导航 | globalSettings、settingsOverlay、persistentState、uiPersistence、windowStartup、applicationRestart、bottomPanel、focusPolicy、nativeMenu、navigation、graph、searchHighlight、sharedObservers、virtualList | 配置持久化、焦点、启动、重启、定位与大列表 |
| 工具链、安装与日志 | rustToolchain、fullSoftwareInstaller、downloadFullSoftware、logging | 工具链选择、软件检测、安装失败反馈与日志 |

Rust 对应测试位于 `src-tauri/tests/`，包含文件读取、数据库、Git、浏览器原生能力以及 `unit/` 等测试，映射见 `src-tauri/tests/host.json`。数据库改动同时执行 Rust 测试和桌面数据库验收。

## CLI 验收

命令及返回字段以 [CLI 使用说明](CLI.md) 为准。CLI 模块回归先运行 `npm run test:rust -- --lib cli::`，确认实际执行了 `src-tauri/src/cli/runtime.rs` 中的测试。全量 Rust 测试已包含这些用例，覆盖视频列表默认参数、同名任务分派、批次绑定、桌面运行时选择和超时后续查。

开发验收使用当前版本 `npm run tauri:dev` 生成的程序，发布验收使用目标安装包安装后的程序。CLI 与桌面共享当前 Windows 用户的媒体库和配置。使用独立测试用户或虚拟机，准备有权使用的本地音视频样例，路径包含中文和空格。关闭用于构建的桌面窗口后先测无桌面会话，再重新启动窗口测桌面联动。测试进程退出前清理本次导入的样例及测试歌单。

在 PowerShell 中通过管道等待程序退出，每条命令结束后立即检查 `$LASTEXITCODE`。下面在内置终端使用 `NEXUSDESK_CLI`，外部终端需把 `$cli` 赋为待测程序的完整路径。测试中文 JSON 管道时，临时将 `$OutputEncoding` 和 `[Console]::OutputEncoding` 设置为无 BOM 的 UTF-8，完成后恢复。验证输出协议时分别检查标准输出和标准错误，保存证据时沿用无 BOM UTF-8 日志要求。

```powershell
$cli = $env:NEXUSDESK_CLI
& $cli --help | ForEach-Object { $_ }
$LASTEXITCODE
& $cli video --action library-list --limit 1 --json | ForEach-Object { $_ }
$LASTEXITCODE
& $cli video --action library-list --limit 1 --select '/data/items' | ForEach-Object { $_ }
$LASTEXITCODE
```

| 编号 | 操作 | 预期结果 |
| --- | --- | --- |
| CLI-01 | 调用 `--help`，以及 `music`、`video`、`job` 的模块和操作帮助 | 退出码为 0，帮助列出对应模块、操作、必填参数与默认值，无需连接桌面 |
| CLI-02 | 调用 `video --action library-list --limit 1`，分别验证文本、`--json` 和 `--select /data/items`，再试 `--limit abc`、非法指针和不存在的输出字段 | 成功退出码为 0，JSON 模式在标准输出写一个无 BOM 的 UTF-8 JSON 值，`--select` 输出所选数组。非法参数或指针返回 `INVALID_ARGUMENT` 和退出码 2，缺失输出字段返回 `NOT_FOUND` 和退出码 1。JSON 错误写入标准错误，标准输出为空 |
| CLI-03 | 用具名选项、`--request-file` 和 `--stdin-json` 分别执行相同的中文曲库筛选。将 `music --action library --json` 的输出通过 `--stdin-bind 'trackId=/data/items/0/id'` 传给 `music --action cover`，再测试重复字段、空输入、越界指针和输入选项互斥 | 三种输入得到相同条目，绑定使用查询返回的曲目 ID。无效输入返回 `INVALID_ARGUMENT` 和退出码 2 |
| CLI-04 | 在无桌面会话的外部终端查询曲库和视频库，以重复 `--paths` 导入样例，再查询返回的条目。用测试曲目创建、读取、更新及删除歌单，用 CLI 定位并删除本次导入的文件 | 本地运行时可按需启动，中文路径及条目顺序正确。重复导入、失效条目、歌单删除及媒体文件删除符合各操作定义。操作结果可通过后续查询和磁盘状态核对 |
| CLI-05 | 执行同模块 `batch`，把前一步返回的 ID 绑定到下一步。分别试引用后续步骤，以及在合法批次的中间步骤查询不存在的 ID | 成功返回按请求顺序排列的 `steps`。错误引用在批次开始前被拒绝。中间步骤失败时停止后续步骤，返回 `completedSteps`、`failedStepId`，先前已提交的操作仍可查询 |
| CLI-06 | 提交视频导入或 MKV 转换任务，在独立 CLI 调用中用 `job` 的 `get`、`list`、`events`、`wait` 查询。另用可控的长任务验证短等待超时、Ctrl+C、续查和取消 | 提交成功退出码为 0，同一运行时内任务 ID 可跨进程使用。完成后 `data.result` 可与磁盘核对。超时返回 124，中断返回 130，两者都可用原 ID 续查。对另一运行中的任务取消后，最终状态为 `canceled`，等待返回退出码 1 |
| CLI-07 | 先在无桌面的外部终端执行 `music --action player-list --json`。启动桌面后，从内置终端及 Codex 会话用 `NEXUSDESK_CLI` 发现音乐、视频标签并更新播放、进度或音量。另从外部终端保留该会话指向的 `NEXUSDESK_CLI_ENDPOINT`，关闭所属桌面运行时后重试 | 无桌面时返回 `DESKTOP_REQUIRED` 和退出码 3。连接后可用 `tabId` 操作对应窗口的播放器，返回值与界面一致。保留的会话指向失效后返回 `SESSION_CLOSED` 和退出码 3 |
| CLI-08 | 执行 `video --action tools --json`，按可用条件验证桌面会话中的音乐在线搜索、歌单批量收藏、视频下载及本地 MKV 转换 | 工具可用状态与当前环境一致。搜索返回分页结果，收藏可复用匹配的本地曲目，下载或转换的任务结果可在相应文件路径核对。用有权使用的样例执行媒体操作，记录依赖或来源不可用时的错误与受阻用例 |

发布验收在外部终端用安装目录中的可执行文件验证 CLI 调用路径，并在覆盖升级后启动新版本桌面应用，重跑 CLI-01、CLI-02 和 CLI-07，确认新版程序能连接当前桌面会话并读取测试数据。记录程序完整路径、版本、命令、退出码、输出和任务 ID。缺少桌面、网络、媒体工具或合适样例时，将受影响步骤记录为 `BLOCKED`。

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

### 自动执行桌面文件回归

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

窗口打开后，在另一个仓库根目录的 PowerShell 会话执行 `npm run test:desktop -- '<上一步输出的临时项目路径>' 19473 --workspace`。标准回归使用 `--workspace`，通过项目按钮的无障碍名称定位项目，检查保存后关闭及双击重开（UI-02）、外部修改冲突（UI-03）、原生标签菜单分屏及搜索（UI-04），以及新建、重命名、删除和撤销删除（UI-05）。省略 `--workspace` 时单独执行 UI-03。

脚本会等待本次右键触发的原生菜单更新，撤销删除前将焦点移回物理文件树。临时项目保留测试文件供复核。另行执行 UI-01 的重启恢复和 UI-05 的 Windows 原生拖放。完成后关闭测试窗口并等开发命令退出。

### Windows 原生拖放验收

标准回归和发布验收均在 UI-05 的临时项目中新建文本文件和目标文件夹。打开文本文件，在物理文件树按住鼠标左键把它拖入目标文件夹。展开目标文件夹，确认文件树和打开标签指向目标，源路径已移除，目标文件内容与移动前一致。将焦点移回文件树，按 `Ctrl+Z`，确认源路径、文件内容及标签恢复，目标文件已移除。

记录 Windows 版本、源路径、目标路径及移动前后和撤销后的状态。实际拖放结果偏离预期时记录 `FAIL`。当前环境无法执行原生鼠标拖放时，仅将这一步记为 `BLOCKED`。向 WebView 派发的合成投放事件单独记录为脚本结果。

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
