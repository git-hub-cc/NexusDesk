# NexusDesk 测试计划
## 环境与准备

1. 在仓库根目录执行 `git status --short`，记录已有改动。测试后再次检查，识别测试产生的文件。
2. 读取 `package.json`、`rust-toolchain.toml` 和本次改动涉及的源码，确认当前命令与工具链。本文按 Node.js 26.x、Rust 1.100.1 编写，后续以仓库声明为准。
3. 检查 `node --version`、`npm --version`。涉及 Rust 时，通过 `npm run cargo -- --version` 核对项目实际使用的 Cargo 版本，并具备 Windows C++ 构建工具、Windows SDK 和 Tauri 所需的 WebView2 环境。
4. 根目录依赖缺失时执行 `npm ci`。官网依赖按 `content/docs/development/website.md` 准备。依赖下载失败时记录错误和网络条件。
5. 桌面验收使用独立临时项目，准备中文及含空格路径、文本、Markdown 和当前模块需要的样例文件。Git 操作使用临时仓库，数据库使用样例副本。

## 执行范围

| 模式 | 执行内容 | 完成条件 |
| --- | --- | --- |
| 快速回归 | 根目录 ESLint、前端构建、本次改动对应的 Node 测试 | 所选命令结束且退出码为 0 |
| 标准回归 | 根目录 ESLint、前端构建、全部 Node 测试、Rust 格式检查、Clippy、Rust 测试 | 六项均有结果，并补充相关桌面验收及 CLI-01、CLI-02 |
| 模块回归 | 快速回归，加下表中的相关测试；涉及 Rust 时增加 Rust 三项检查；涉及 CLI 时执行受影响的 CLI 用例 | 相关模块及其调用链均完成验证 |
| 发布验收 | 标准回归，加安装、升级、重启恢复、卸载和目标安装包验证，并用安装后的程序执行 CLI 验收 | 在目标 Windows 环境完成并保留证据 |

前端改动执行 `npm run build` 和 `npm run lint`。Rust 改动执行格式检查和 `npm run lint:rust`。仅文档改动检查内容、路径和命令是否与仓库一致；涉及官网时增加官网构建。

涉及代码改动时，各回归模式均审查本次改动及直接受影响的调用处，并在测试报告中记录结论。

## 代码审查

### 确定变更范围

参照 [Pullfrog 的 PR 审查方式](https://github.com/pullfrog/pullfrog#what-is-pullfrog)，由代码代理结合仓库规则、需求和测试证据审查差异。先读 `AGENTS.md` 和任务验收条件，有 PR 时一并核对描述、关联问题、已有审查意见和可用的 CI 日志。

在仓库根目录按场景选择命令。每条命令执行后检查退出码，`git diff --check` 只检查空白错误和冲突标记等问题。

| 场景 | 操作 |
| --- | --- |
| 本地改动 | 对照任务开始时的 `git status --short`，用 `git diff HEAD --` 查看已暂存和未暂存的总差异，执行 `git diff --check HEAD --`。逐个读取本次新增的未跟踪文件。已有改动与本次修改重叠时，对照修改前记录确认归属。 |
| PR 审查 | 将 `$reviewBase` 和 `$reviewHead` 分别设为实际目标分支和 PR 头部的本地可解析提交。运行 `git diff --name-status "$reviewBase...$reviewHead" --` 核对清单，用 `git diff "$reviewBase...$reviewHead" --` 阅读从共同祖先到 PR 头部的差异，再运行 `git diff --check "$reviewBase...$reviewHead" --`。缺少提交或共同祖先时记录阻塞。 |

### 逐项核对

从变更行追踪到实际入口、调用方和测试。将修改前后的行为与验收条件对照，按下表选择适用场景，并按“模块选择”运行对应回归。

| 检查项 | 检查方法 |
| --- | --- |
| 行为回归 | 验证正常输入、空值或边界值、失败与重试。核对返回值、错误提示及实际写入结果。涉及持久化时，用旧版数据验证读取、保存和重启恢复。 |
| 跨模块接口 | 用 `rg -n -F -- '命令名或事件名' src src-tauri tests` 搜索实际标识符，核对前端调用、Tauri 注册、Rust 实现和测试中的参数、序列化字段、返回值及错误约定。涉及 CLI 时对照 `CLI.md`。 |
| 异步与资源释放 | 涉及异步任务时，覆盖连续触发、取消、切换项目和关闭窗口，核对过期结果是否覆盖新状态，检查监听器、计时器和子进程是否按预期释放。 |
| 测试覆盖 | 对照需求检查断言是否覆盖变化的行为。修复缺陷时优先用同一用例在修复前复现、修复后复验。缺少自动化覆盖时记录可重复的操作、预期结果和实际表现。 |
| 无效代码 | 结合 ESLint、Clippy 和引用搜索，检查未使用的导入、变量、函数、组件和样式，以及不可达分支。确认候选项是否仍通过动态加载、事件注册、Tauri 命令、平台条件或功能开关使用。 |
| 冗余代码 | 对照受影响的调用链和已有实现，检查重复的组件结构、状态处理、校验及可由现有组件或函数承担的逻辑。记录重复位置，并核对输入、错误处理和副作用是否一致。 |
| 封装评估 | 优先评估现有组件或函数能否复用。发现 3 处或以上相似结构、交互或状态处理时，评估提取共享组件。现有组件无法满足明确需求，且直接扩展会引入大量特例或使接口难以理解时，也可提出重构建议。结合差异、接口复杂度和维护成本，记录是否需要封装及其理由。 |
| 脚本乱码 | 对新增或修改的脚本，按实际执行环境核对文件编码和中文提示。涉及原生命令时，核对标准输出、标准错误及落盘日志中的中文。安装器调用的 `.ps1` 使用带 BOM 的 UTF-8，在线安装按下文执行 INSTALL-01。 |

建议重构时，列出涉及位置、方案和影响范围，与用户共同评估。取得明确同意后方可实施，并验证受影响的调用处。

### 反馈与复审

1. 优先列出可能造成数据丢失、崩溃或核心流程中断的问题，再列出其他行为偏差。每个根因记录一次，附相关调用位置。用具体输入、调用路径或失败用例说明预期与实际差异。证据不足的疑点列入待验证项。
2. 已确认违反验收条件的缺陷记为 `FAIL`。必要验证缺少环境或样例时记为 `BLOCKED`。风格和封装建议单独记录。审查通过需确认已覆盖选定范围，并给出验证依据。
3. 收到新提交或修复后，检查相对上次审查的增量，结合本次完整差异复核原问题，重跑相关用例。关联已有意见，标明已解决、仍存在或待验证，并记录新增问题。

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
$testResults += Invoke-TestStep -Name 'rust-format' -Command 'npm.cmd' -CommandArgs @('run', 'cargo', '--', 'fmt', '--manifest-path', 'src-tauri/Cargo.toml', '--check')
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
npm --prefix content/website run build
```

`<测试名称关键字>` 是待替换占位符。Rust 测试入口会生成测试宿主并注入测试映射，执行时使用项目的 `test:rust` 脚本。Clippy 脚本负责项目工具链和缓存配置。默认 Clippy 警告单独记录，退出码按脚本原有行为判定。

顺序执行 Rust 自动化、桌面验收和 LibreOffice 补测。关闭本次 `tauri:dev` 启动的窗口并等命令结束，再执行 LibreOffice 补测。需要记录结果时，在同一日志目录调用 `Invoke-TestStep -Name 'libreoffice' -Command 'npm.cmd' -CommandArgs @('run', 'test:libreoffice')`。

### Rust 专项测试

在仓库根目录按需执行。各命令核对实际通过数和用例名，缺少必填环境变量或模型文件时报告 `BLOCKED` 并返回 2。保留默认测试的忽略标记，避免误运行需要父进程的辅助用例。

```powershell
# 分别记录 1080p、4K 贴图耗时和 1、10 MiB 文件的摘要及原子保存耗时
npm run test:performance
npm run test:performance -- --release

# 从列表选择状态为 device 的已授权测试设备，替换示例序列号
adb devices
$env:NEXUSDESK_MIRROR_TEST_SERIAL = '测试设备序列号'
npm run test:android
```

Android 两项用例串行检查文件往返传输和 scrcpy 音视频流及端口释放。性能测量在同一台空闲机器上执行，记录各次输出，用例通过仅表示测量完成。

### Android、Codex、链接和 Remotion 专项回归

在仓库根目录运行。前两条离线命令使用模拟设备、配置和事件，不要求连接手机或登录账号。Android 真机另按上节执行，核对镜像期间的熄屏时间和关闭后的原始值。

```powershell
node --test tests/androidMirror.test.mjs tests/codexSettings.test.mjs tests/chatMarkdown.test.mjs tests/httpStreamExtraction.test.mjs
npm run test:rust -- --lib -- android_mirror codex_settings
```

Remotion 的浏览器用例默认跳过。准备 Edge、FFmpeg 及品牌项目开发依赖（首次安装执行 `npm ci --prefix content/brand`）。在新的 PowerShell 会话运行以下命令，核对开发模式、缺少 React Refresh 时的生产模式、热更新、文字编辑、媒体分析、导出与取消。记录实际编码路径，回退软件编码时不能将 GPU 编码标为通过。

```powershell
$env:REMOTION_EDGE_TEST = '1'
node --test tests/remotion-native.test.mjs tests/remotion.test.mjs
```

### Sherpa-ONNX 模型补测

升级 Sherpa-ONNX 或其运行库时，使用本地 SenseVoice 模型和一段有预期文字的语音样例。测试会验证两次识别以及取消检查。有桌面会话时，同时用 CLI 提交转写并等待同一任务 ID 完成，核对 `data.result.text`。

将下列路径替换为实际文件。`NEXUSDESK_STT_MODEL` 指向同时含 `model.int8.onnx` 和 `tokens.txt` 的目录。样例转换需要本机 `ffmpeg`，输出格式为 16 kHz 单声道小端 float32。`NEXUSDESK_STT_EXPECT` 可设置要匹配的文字片段。

```powershell
$env:NEXUSDESK_STT_MODEL = 'C:/测试样例/SenseVoice 模型'
$env:NEXUSDESK_STT_AUDIO = 'C:/测试样例/语音 回归.f32'
$env:NEXUSDESK_STT_EXPECT = 'hello world'
ffmpeg -nostdin -hide_banner -loglevel error -i 'C:/测试样例/语音 回归.wav' -ac 1 -ar 16000 -f f32le $env:NEXUSDESK_STT_AUDIO
if ($LASTEXITCODE -ne 0) { throw '语音样例转换失败' }
npm run test:stt
```

`test:stt` 默认读取 `src-tauri/resources/stt-model`，可通过环境变量覆盖。专项入口要求提供样例和非空预期文字。使用日志函数时传入 `@('run', 'test:stt')`。报告记录两次识别的匹配结果及测试退出码。模型或样例缺失时记录 `BLOCKED`。

## 模块选择

表中的前缀用于定位文件。AI 应先列出匹配文件，再将实际文件路径传给 `npm test --`，可用 `Get-ChildItem -LiteralPath tests -File | Where-Object { $_.Name -match '^(workspace|saveShortcut)' }` 获取文件列表。共享状态、路径、持久化或跨模块接口改动执行全部 Node 测试。

| 改动模块 | `tests/` 中的文件名前缀 | 重点验证 |
| --- | --- | --- |
| 工作区、保存、文件树 | workspace、saveShortcut、fileOperationHistory、fileTree、localHistory、tree、logicalTree、linkDirectory、paths、recentProjects | 保存队列、外部变更冲突、撤销恢复、中文路径、切换项目 |
| 编辑器与预览 | editor、expandSelection、formatCode、qmlHighlight、markdown、wikiLink、document、pdfPreview、imagePreview、spreadsheetPreview | 分屏、光标定位、格式化、链接跳转、预览错误反馈 |
| Git | git、cloneProject、codexCommitMessage | 暂存、差异、冲突、提交、撤销、工作区与索引一致性、HTTPS 远程刷新（UI-13） |
| 浏览器 | browser、codex-bound-browser、codexBrowserLaunch | 导航、标签生命周期、布局、下载、链接与会话恢复 |
| 聊天、Codex | chat、codex | 输入发送、Markdown、滚动、配置、导出与启动 |
| 终端、远程 | terminal、remoteWorkspace | 工作目录、输入焦点、历史记录、链接、断线与重连 |
| Remotion | remotion、remotion-native | 预览、元数据、热更新、时间轴、文字编辑及导出，按专项回归启用 Edge 用例 |
| 媒体、语音 | music、gdMusic、video、speech、douyinResolver | 播放进度、快捷键、歌词、麦克风权限与识别结束 |
| CLI | 涉及播放器或媒体界面时选择 music、video 相关测试 | CLI Rust 测试和命令行验收，重点覆盖参数、输出、任务与桌面会话 |
| Android | android | 连接、镜像窗口、文件传输、关闭与资源释放 |
| HTTP、网络 | http、curlToHttp、network | 请求转换、响应预览、流式内容、消息与错误展示 |
| 设置、窗口、导航 | globalSettings、settingsOverlay、persistentState、uiPersistence、windowStartup、applicationRestart、bottomPanel、focusPolicy、nativeMenu、navigation、graph、searchHighlight、sharedObservers、virtualList | 配置持久化、焦点、启动、重启、定位与大列表 |
| 工具链、安装与日志 | rustToolchain、fullSoftwareInstaller、downloadFullSoftware、logging | 工具链选择、软件检测、安装失败反馈与日志 |

Rust 对应测试位于 `src-tauri/tests/`，包含文件读取、数据库、Git、浏览器原生能力以及 `unit/` 等测试，映射见 `src-tauri/tests/host.json`。数据库改动同时执行 Rust 测试和桌面数据库验收。

## CLI 验收

命令及返回字段以 [CLI 使用说明](CLI.md) 为准。CLI 模块回归先运行 `npm run test:rust -- --lib cli::`，确认实际执行了 `src-tauri/src/cli/runtime.rs` 中的测试。全量 Rust 测试已包含这些用例，覆盖视频列表默认参数、同名任务分派、批次绑定、桌面运行时选择和超时后续查。

用 `npm run test:cli -- '<待测程序的完整路径>'` 一次执行 CLI-01、CLI-02。脚本用原始字节分别验证标准输出和标准错误，并检查 UTF-8、BOM、JSON 结构和退出码。在无桌面会话的独立 Windows 测试账号中追加 `--headless`。脚本会先核对播放器查询返回 `DESKTOP_REQUIRED`，再验证视频库能通过本地 CLI 运行时读取。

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
| UI-13 | 在跟踪 HTTPS 远程分支的临时仓库中，依次验证远程分支与本地同步、远程分支领先一个提交时的「刷新远程 Git 状态」 | 分别显示「远程分支已是最新」和「发现远程更新（落后 1 个提交）」。远程跟踪引用已更新，本地 HEAD、暂存区和工作区保持原状，无 TLS 错误 |

### 交互专项验收

| 编号 | 操作 | 预期结果 |
| --- | --- | --- |
| UI-14 | Android 窗口及全屏下分别在画面、留白、工具按钮滚动，尝试 Ctrl 或 Meta 加滚轮。快速滚动中切换标签、隐藏窗口，再断开重连 | 画面内按指针位置滑动，留白使用默认中心。控件和缩放组合键不触发手势。恢复后无旧手势或重复监听，控制台无被动监听器阻止默认事件的警告 |
| UI-15 | 记录测试设备原熄屏时间。分别运行主屏、副屏，测试正常退出、启动失败、断线后重连、快速重连和关闭应用。另在主屏期间手动更改熄屏时间 | 主屏在线时延长熄屏时间，副屏不覆盖。正常退出恢复原值，保留用户手动更改。设备不可达时检查失败日志，重连后核对实际值，必要时手动还原并记录偏差 |
| UI-16 | 在隔离测试账户中从只有 model 的旧配置启动，使用测试密钥。添加、切换、删除模型，切换配置组，重启后新建会话 | 默认组保留原模型和密钥，界面不回显密钥。模型列表按组独立，删除最后一项回到默认值。重新打开设置及新会话使用已保存选择 |
| UI-17 | 左右分屏分别从对话和 HTTP 响应的 URL 列表左击、中击、右击含查询参数和片段的链接，另点对话邮件链接 | 左键和中键只在来源分屏打开一个内置浏览器标签，地址完整。右键不打开标签，邮件链接保留原行为 |

标准回归执行 UI-01 至 UI-05，并执行改动涉及的其他项目。外部服务、账号、设备、模型和 GUI 自动化能力缺失时记录 BLOCKED。发布验收补充目标安装包的首次安装、覆盖升级、启动、旧数据读取、卸载结果，并记录安装包版本和测试系统版本。

### HTTPS 远程 Git 刷新回归（UI-13）

1. 使用当前构建的 Windows 桌面应用打开最新的临时克隆。确认 `origin` 使用 HTTPS，当前分支跟踪对应测试分支。在临时克隆中执行 `git ls-remote --exit-code origin HEAD`，确认命令行能够访问远程。记录本地 `git rev-parse HEAD`、`git status --porcelain` 和 `git diff --cached` 的输出。
2. 在 Git 面板点击「刷新远程 Git 状态」，核对同步提示。通过另一份克隆向同一测试分支推送一个提交，推送完成后直接回到待测应用，再点击同一按钮。
3. 在待测克隆中执行 `git rev-parse '@{upstream}'` 和 `git rev-list --count 'HEAD..@{upstream}'`。确认远程跟踪引用指向新提交、落后数为 `1`，并对照步骤 1 核对本地状态。
4. 如果命令行可访问远程，但应用提示 `there is no TLS stream available; class=Ssl (16)`，记录为失败，并保存应用版本及原始报错。如果命令行也无法访问测试远程，记录为 `BLOCKED` 并附上命令行错误。

配套离线回归执行 `npm run test:rust -- --test git libgit2_supports_https_and_ssh_remotes`，确认应用链接的 libgit2 启用了 HTTPS 和 SSH。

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
    npm run tauri:dev -- --no-watch -- -- -- --project $desktopProject
} finally {
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $desktopPreviousBrowserArguments
}
```

窗口打开后，在另一个仓库根目录的 PowerShell 会话执行 `npm run test:desktop -- '<上一步输出的临时项目路径>' 19473 --workspace`。标准回归使用 `--workspace`，通过项目按钮的无障碍名称定位项目，检查保存后关闭及双击重开（UI-02）、外部修改冲突（UI-03）、原生标签菜单分屏及搜索（UI-04），以及新建、重命名、删除和撤销删除（UI-05）。省略 `--workspace` 时单独执行 UI-03。

脚本会等待本次右键触发的原生菜单更新，分屏后等待菜单隐藏再点击左侧标签，并核对左侧编辑器内容。撤销删除前将焦点移回物理文件树。临时项目保留测试文件供复核。另行执行 UI-01 的重启恢复和 UI-05 的 Windows 原生拖放。完成后关闭测试窗口并等开发命令退出。

已有当前源码构建的开发版程序时，可在空闲的 1420 端口使用 `npm run test:desktop -- '<新临时项目路径>' 19473 --workspace --restart '<开发版程序完整路径>'` 自动完成 UI-01。项目需包含上面的回归夹具，首次启动应使用尚未保存分屏的临时项目。脚本自行启动 Vite 和两次桌面进程，拖动编辑器分隔条至最小尺寸、切换底部面板宽度和显隐，并比较重启前后的分屏比例与内容。WebView 的意外错误会使检查失败。命令同时记录进程启动到项目可操作、导航到 DOM 可交互及到项目可操作的耗时，供同一环境重复测量。原生文件拖放仍按下节检查。

### Windows 原生拖放验收

在可交互的 Windows 桌面上，可给重启验收命令追加 `--native-drag`，一次完成 UI-01 至 UI-05。脚本在临时项目内创建唯一目标文件夹，使用 Win32 鼠标输入移动已打开的文本夹具，执行撤销，并核对三个阶段的文件树、标签路径和磁盘内容。运行期间请保持测试窗口在前台，暂停操作鼠标。省略此参数时仍需单独验收拖放。

```powershell
npm run test:desktop -- $desktopProject 19473 --workspace --restart '<开发版程序完整路径>' --native-drag
```

标准回归和发布验收均在 UI-05 的临时项目中新建文本文件和目标文件夹。打开文本文件，在物理文件树按住鼠标左键把它拖入目标文件夹。展开目标文件夹，确认文件树和打开标签指向目标，源路径已移除，目标文件内容与移动前一致。将焦点移回文件树，按 `Ctrl+Z`，确认源路径、文件内容及标签恢复，目标文件已移除。

记录 Windows 版本、源路径、目标路径及移动前后和撤销后的状态。实际拖放结果偏离预期时记录 `FAIL`。当前环境无法执行原生鼠标拖放时，仅将这一步记为 `BLOCKED`。向 WebView 派发的合成投放事件单独记录为脚本结果。

## 在线安装验收

### 安装脚本乱码（INSTALL-01）

改动 `src-tauri/install-online-software.ps1`、在线安装钩子或 WinGet 输出处理时执行本项，发布在线安装包时复验。覆盖变更集 `4c5b2bbb` 修复的 Windows PowerShell 5.1 下 WinGet 中文输出乱码。

1. 在仓库根目录运行下列命令，确认脚本以 UTF-8 BOM 开头，且能严格按 UTF-8 解码。对照脚本中的中文提示，确认内容可读。

   ```powershell
   $installerScriptPath = (Resolve-Path -LiteralPath 'src-tauri/install-online-software.ps1').Path
   $installerScriptBytes = [IO.File]::ReadAllBytes($installerScriptPath)
   if ($installerScriptBytes.Length -lt 3 -or
       $installerScriptBytes[0] -ne 0xEF -or $installerScriptBytes[1] -ne 0xBB -or $installerScriptBytes[2] -ne 0xBF) {
       throw '在线安装脚本缺少 UTF-8 BOM'
   }
   $installerScriptEncoding = [Text.UTF8Encoding]::new($false, $true)
   $installerScriptEncoding.GetString($installerScriptBytes, 3, ($installerScriptBytes.Length - 3))
   ```

2. 在有 WinGet 的中文 Windows 测试环境运行待测在线安装包，使用默认控制台代码页，记录代码页和 WinGet 版本。准备至少一个未安装的功能依赖，确认安装流程实际执行 WinGet 查询和安装。另验证一次会产生中文标准错误的 WinGet 失败场景，例如临时断网使 WinGet 查询源失败。
3. 打开安装详情，并用 `Get-Content -LiteralPath (Join-Path $env:TEMP 'NexusDesk-online-software.log') -Encoding UTF8` 读取本次日志。逐项核对脚本的「正在检查」「正在安装」及失败提示，以及 WinGet 写入标准输出和标准错误的中文原文。安装详情和日志中的对应内容均应可读，无乱码或替换字符 `�`。
4. 保存安装详情截图和本次日志，记录安装包版本、Windows 版本及失败场景。任一处中文乱码记为 `FAIL`。缺少在线安装包、WinGet 或无法触发带中文输出的场景时，将对应步骤记为 `BLOCKED`。

## 依赖升级回归

### 批次执行与合入条件

1. 用升级前的版本运行相关用例，保存样例副本和预期结果。旧版生成的 Zstandard 请求或响应、用户配置、面板布局和 SQLite 数据库应保留原始副本，供新版复测。Office、PDF 和 ZIP 优先复用已有样本，记录文件来源、格式和预期内容。样本或环境缺失时，按下文记录为 `BLOCKED`。
2. 按下列阶段和提交粒度执行模块回归。Rust 批次运行格式检查、Clippy 和 Rust 测试，前端批次运行 ESLint、构建及相关 Node 测试。按用例补真实桌面验收，官网改动同时执行官网构建。每阶段收尾执行标准回归，涉及 Windows 原生绑定或 ONNX Runtime 时增加发布验收。
3. 核对对应依赖清单及锁文件中的实际解析版本和功能开关。在根目录用 `npm run cargo -- tree --manifest-path src-tauri/Cargo.toml --locked` 检查 Rust 依赖链，必要时追加 `-e features -i <包名>@<版本>` 检查启用的功能。前端在根目录及受影响的 `content/website` 中用 `npm ls` 检查实际版本和依赖关系。
4. 逐用例记录提交、解析版本、样例、预期与实际结果。保留自动化日志和桌面证据，安装包用例另记包型、版本及 Windows 版本。该批次所需用例全部 `PASS` 后方可合入。

### 阶段 1 · 小跨度 Rust 更新

| 编号 | 升级目标 | 操作与通过条件 |
| --- | --- | --- |
| DEP-01 | `base64 → 0.23.1` | 在 HTTP 请求编辑器读取已知二进制响应并提取 Base64，再用聊天 Data URL 导入或 Git 二进制差异保存与恢复覆盖 Rust 解码。核对含填充的标准 Base64 文本和还原后的字节，非法字符或错误填充沿用原入口的错误反馈。 |
| DEP-02 | `winreg → 0.56.0`，可先升级 | 核对该依赖链可使用 `windows-sys 0.61.2`。在 Windows 上分别测试有受支持浏览器和无有效注册项的环境。浏览器选择列表及启动路径与实际安装一致，缺失或失效路径按旧版行为处理。 |
| DEP-03 | `zstd → 0.14.6` | 用升级前保留的 Zstandard 数据重放 Codex 代理的压缩请求及诊断响应。核对解压后的 JSON、请求改写及诊断正文，截断或损坏数据按原路径处理，下一次正常请求仍可用。补跑 `fallback_rewrites_compressed_json_and_rejects_server_context` 和 `decodes_compressed_diagnostic_copies`。 |
| DEP-04 | `tokio-tungstenite → 0.30.0` | 补跑 `mirror_video_socket` 相关 Rust 测试。真机启动 Android 镜像、确认首帧与画面持续更新，断开设备或链路后重连，再关闭并重开镜像。核对新会话恢复画面和控制，关闭前的连接与资源已释放。 |

### 阶段 2 · 单功能迁移

每项单独提交，`reqwest` 使用独立的网络验收记录。

| 编号 | 升级目标 | 操作与通过条件 |
| --- | --- | --- |
| DEP-05 | `gray_matter → 0.3.2` | 用含中文 `type`、无元数据、空或非法 YAML 以及非字符串 `type` 的 Markdown 样例验证工作区索引与逻辑分类。比较旧版的分类结果和异常输入回退，编辑 `type` 后保存并重新索引。 |
| DEP-06 | `pdf-extract → 0.12.1` | 从物理文件树将现有多页文本 PDF 提取为 Markdown，逐页核对中文、段落顺序和关键文本。使用无文字层和损坏 PDF 核对旧版提示与输出行为。覆盖 `pdf_markdown` 相关 Rust 测试。 |
| DEP-07 | `imageproc → 0.27.0` | 运行 `npm run test:rust -- --lib bundled_models_recognize_text_and_blank`，使用清晰、倾斜或旋转的含字图及空白图测试 OCR，核对文字方向、顺序和空输出。另开启 Windows 原生截图，检查选区尺寸和操作栏等文字的字形、位置与清晰度。 |
| DEP-08 | `@xyflow/react → 13.1.0` | 跑 `tests/treeGraph.test.mjs`，打开普通树图和反向生成树。验证拖动、缩放、适配视图、小地图、双击定位和节点菜单，确认节点连线正确、普通树图编辑可保存且重新打开后同步到源码。 |
| DEP-09 | `reqwest → 0.13.5` | 核对迁移后的系统代理、TLS、JSON、流式与 multipart 能力。用受控 HTTP 服务和代理日志确认系统代理路径及直连路径；用有效证书和证书异常端点分别核对实际调用入口的 TLS 策略。让 SSE 响应分段延迟返回，确认结束前已收到内容、取消及超时可收尾。multipart 上传用含中文和空格的文件名，由服务端比对字段与原始字节。补验 HTTP 编辑器及 Codex 代理转发。 |

### 阶段 3 · 文档和归档

| 编号 | 升级目标 | 操作与通过条件 |
| --- | --- | --- |
| DEP-10 | `calamine → 0.41.0` 与 `zip → 9.10.1` 同批 | 核对 `calamine` 的 `zip ^9.1` 依赖与应用归档使用的解析版本，保持现有 `deflate` 配置。读取已有多工作表文件及旧版 `.xls`，核对工作表顺序、日期、公式单元格的已有显示规则和空值。读取含 Deflate 条目的 Office 容器和浏览器扩展 ZIP，导出 Codex 诊断 ZIP 并解压核对文件名及内容。截断归档、无效表格和缺失附件提供明确反馈，失败后仍可打开正常样例。 |
| DEP-11 | `cfb → 0.17.0`，同阶段单独提交 | 用现有二进制 `.doc`、`.ppt` 和带 OLE 嵌入附件的 Office 样例验证相应预览、转换或提取入口，核对文本、附件字节与去重。用损坏复合文件或缺失流的样例确认错误反馈及后续正常转换。执行 `document_conversion` 相关 Rust 测试，并按前文执行 LibreOffice 补测。 |

### 阶段 4 · 界面和拖放

| 编号 | 升级目标 | 操作与通过条件 |
| --- | --- | --- |
| DEP-12 | `react-arborist → 5.3.1`，与旧拖放依赖一组评估 | 当前四类树共用拖放管理器。先迁移 Arborist 5 的 `@dnd-kit/core` 依赖接入，在同一桌面会话检查物理树、逻辑树、Git 树与 Android 文件树的展开、选中及定位。按现有功能验证物理树移动和撤销、逻辑树链接、Git 树保持禁止拖放、Android 文件投放和传输，另跑 Windows 原生拖放用例。迁移后搜索旧拖放库调用，仍有调用时将 `dnd-core` 和 `react-dnd-html5-backend` 一起升级到 `16.0.1`，重跑本用例。 |
| DEP-13 | `lucide-react → 1.96.0`，桌面端和官网同步 | 构建桌面端和官网。查看 Git 面板用 `createLucideIcon` 生成的自定义图标、常用桌面图标及官网生成的导航和功能页图标，核对名称映射和实际渲染。 |
| DEP-14 | `react-resizable-panels → 4.28.1`，单独提交 | 跑 `tests/workspacePanelSizing.test.mjs`。用升级前保存的布局启动新版，拖动分隔条到大小边界，切换侧栏或最小化后恢复，关闭重开确认尺寸与可见状态恢复。若需更新测试使用的包内入口，保留原尺寸断言。 |
| DEP-15 | `tailwindcss → 4.3.5`，单独提交 | 构建后检查文件树、工具栏、编辑区和弹窗的亮色及暗色主题。使用同窗口尺寸对照旧版，核对间距、边框、溢出、焦点、悬停及选中状态，确认实际使用的动态样式在生产构建中生效。 |

### 阶段 5 · 文件系统和 Windows 原生依赖

| 编号 | 升级目标 | 操作与通过条件 |
| --- | --- | --- |
| DEP-16 | `dirs → 7.0.0`，先单独验证 | 用同一 Windows 测试用户执行覆盖升级，比较配置、工作区、浏览器配置文件、媒体库、语音模型及数据库的实际解析路径，确认原数据可读取，写入落在预期路径且重启后可见。 |
| DEP-17 | `notify → 9.0.1`，单独升级 | 在临时项目中从外部创建、连续写入、重命名和删除文件，验证树和编辑区刷新以及 UI-03 的冲突保护。切换项目后确认旧项目的变化不会误刷新当前项目。跑 `tests/workspaceWatcher.test.mjs` 和 Rust 工作区监听测试。 |
| DEP-18 | `git2 → 0.22.0`，单独升级 | 执行 UI-06 和 UI-13，运行 UI-13 的配套离线回归。在已有临时仓库和含空格的路径中验证克隆、冲突、撤销和工作区刷新，核对暂存区、提交及分支状态与命令行 Git 一致。 |
| DEP-19 | `windows`、`windows-core`、`windows-sys → 0.101.0`，联合验证 | 核对应用直接依赖的绑定版本与 Win32 功能，允许 Cargo 为 `winreg` 保留 `windows-sys 0.61` 系列。用目标 Windows 安装包验证首次安装、覆盖升级及卸载，实测剪贴板和原生拖放、截图和全局快捷键、窗口交互与终端启动及关闭。 |
| DEP-20 | `rusqlite → 0.44.0`，单独提交 | 核对 `bundled` 功能。用升级前的数据库副本跑 Rust 数据库测试和 UI-11，核对已有表结构、记录和 BLOB，验证增删改、关闭重开、无效 SQL 后继续查询及数据一致性。 |

### 阶段 6 · 有前置条件的升级

| 编号 | 升级目标 | 前置条件与通过条件 |
| --- | --- | --- |
| DEP-21 | 根目录与 `content/website` 的 `typescript → 7.1.2`，分别与各自检查工具一同升级 | 保存 `typescript-eslint` 和 `@astrojs/check` 明确支持 TypeScript 7 的版本说明，两项支持均确认后推进。核验根目录构建脚本可启动新版类型检查器，执行 `npm run build`、`npm run lint`、`npm --prefix content/website run check` 和 `npm --prefix content/website run build`，确认两处均用锁定的新版完成检查。 |
| DEP-22 | `ort → 2.0.0-rc.15`，候选版单独评估 | 先运行 DEP-07 的 OCR 样例，再用目标 Windows 安装包在干净环境实测截图 OCR 和文档 OCR，核对 `tests/fixtures/ocr.png` 中的“中文测试”和“12345”及扫描文档输出。使用同一安装后的桌面会话依次执行 OCR、语音识别、OCR，重启后再以语音识别开头反向验证，另按 Sherpa-ONNX 小节补测。记录包型、ONNX Runtime 加载情况、模型与输出；确认两种功能共存，且没有 DLL 加载失败、符号冲突或崩溃后合入。 |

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

### 代码审查

记录审查基线、目标版本、受影响的调用链和对应测试。分别报告行为回归、测试覆盖、无效代码、冗余代码和封装评估的结论。无已确认缺陷时注明已核对的范围。

| 文件与行号 | 影响及优先级 | 触发条件与判断依据 | 修复建议 | 处理状态与复验证据 |
| --- | --- | --- | --- | --- |

### 失败与阻塞

逐项记录实际结果、预期结果、复现步骤和缺少的执行条件。

### 警告与待验证项

列出警告、SKIP 项及依据、修复后的重跑结果、测试产生的文件和残留进程。
```
