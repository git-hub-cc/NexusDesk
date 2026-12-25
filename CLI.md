# NexusDesk CLI 接口设计

## 设计范围

NexusDesk 采用 `nexusdesk` CLI 作为脚本和工具的对外调用入口。本文以 NexusDesk 0.1.45 的桌面功能为基线。应用可执行文件已实现 `music`、`video` 及配套的 `job`，其余模块的命令表描述后续接口。播放器、音乐在线搜索与批量收藏、视频下载使用桌面会话。其余已实现的操作可按需启动本地运行时，任务 ID 可跨调用使用，在所属运行时退出后失效。

功能基线的版本记录见 [更新记录](docs/changelog/index.md)。

## 类型约定


`id` 为服务返回的不透明字符串，`str` 为文本，`path` 为路径，`url` 为地址，`bool` 为布尔值，`int` 为整数，`uint` 为非负整数，`num` 为数值，`ratio` 为 0 到 1 的数值。花括号中的斜杠分隔可选枚举值。标记 `?` 的参数可省略，`=` 后为默认值。页码从 1 开始，偏移和数组下标从 0 开始。毫秒、字节和像素在参数名或字段名中标明。jobState 对应 Job.state 枚举。

## 调用方式

NexusDesk 内置终端和 Codex 会话通过 `NEXUSDESK_CLI` 获取程序的完整路径，并自动连接启动会话的 NexusDesk 窗口。在外部终端中，可通过安装目录下的程序路径调用，或把该目录加入当前终端的 PATH。Windows PowerShell 通过管道等待桌面可执行文件退出，管道结束后可读取 `$LASTEXITCODE`。

```powershell
& $env:NEXUSDESK_CLI music --action library --json | ForEach-Object { $_ }
& $env:NEXUSDESK_CLI music --action player-list --json | ForEach-Object { $_ }
```

`--timeout-ms` 可设置输入和请求的时限，普通操作默认 30000 毫秒。本地运行时启动或连接最多等 5000 毫秒。任务的等待时限由 `--wait-ms` 控制，若同时传 `--timeout-ms`，等待采用较短时限。先提交、再用任务 ID 分段等待，可在每次 shell 调用之间检查进度。批次使用整个批次的请求时限。

```powershell
nexusdesk <模块> --action <操作> [--参数 值] [--json]
nexusdesk <模块> --action <操作> --request-file request.json --json
nexusdesk <模块> --action <操作> --stdin-json --json
nexusdesk <模块> --action <操作> --stdin-bind '<字段名>=<JSON Pointer>' [--stdin-bind ...] [--参数 值] --json
nexusdesk <模块> --action <操作> --select <JSON Pointer>
nexusdesk --help
nexusdesk <模块> --help
nexusdesk <模块> --action <操作> --help
```

- 每个模块只有一个命令入口。`--action` 选择操作，必须在命令行提供，帮助调用除外。模块帮助列出可用操作，操作帮助列出请求字段、必填项、互斥条件、默认值与返回类型。
- 命令行使用具名选项。布尔值传 `true` 或 `false`。标量数组使用重复选项，例如 `--track-ids trk_1 --track-ids trk_2`。对象与对象数组使用 JSON 输入。请求对象的键使用 camelCase，例如 `trackIds`。
- `--request-file` 和 `--stdin-json` 分别从 UTF-8 文件和标准输入读入一个请求对象。两者互斥，可用具名选项补充不同字段。输出和输入控制选项位于请求对象之外。异步操作的 `--wait-ms` 对应请求字段 `waitMs`。
- 文本结果写入标准输出，错误和诊断写入标准错误。`--json` 成功时在标准输出写入一个 `{"ok":true,"data":...}`，失败时在标准错误写入一个 `{"ok":false,"error":{...}}`，标准输出为空。机器可读输出使用无 BOM 的 UTF-8。
- `--select` 隐含 JSON 模式，在完整成功对象上按 RFC 6901 JSON Pointer 取值。标准输出只写所选值的单行 JSON 和换行，字符串保留 JSON 引号，显式 `null` 保留为 `null`。指针语法无效在执行前返回 `INVALID_ARGUMENT`。结果中无对应值时返回 `NOT_FOUND`，此时业务操作可能已执行。后续仍需绑定字段的写操作建议输出完整 JSON。
- 退出码为 `0` 成功或任务已接受，`1` 执行失败，`2` 参数错误，`3` 依赖或会话不可用，`4` 权限或版本冲突，`124` 等待超时，`130` 调用被中断。

## 管道参数绑定

- `--stdin-bind 'projectId=/data/id'` 从标准输入读取一个 JSON 值，按指针取值并绑定到下游同名请求字段。多条绑定从同一个输入取值。映射按第一个 `=` 分隔，右侧为空时绑定整个输入，例如 `--stdin-bind 'projectId='`。
- 绑定保留 JSON 类型，数组或对象可直接绑定到类型匹配的字段。输入字符串中的空格、换行和前导 `--` 按数据处理。需要筛选列表或组合多个来源时，可用 PowerShell 或 jq 生成请求对象。
- `--stdin-bind` 可与具名选项及 `--request-file` 合用，与 `--stdin-json` 互斥。重复写入同一字段、JSON 重复键、空输入、无效 JSON、多个顶层值、未知字段、无效指针、目标缺失、数组越界、类型不符及必填字段缺失均在执行业务前返回 `INVALID_ARGUMENT`。显式 `null` 按目标字段的可空规则校验。

## 同模块批量执行

支持批次的模块通过 `--action batch` 接收一个包含非空 `steps` 数组的请求对象。步骤形如 `{id:str,action:str,args:object,bind?:object}`。步骤 ID 在批次内唯一且区分大小写。action 使用当前模块的单步操作名。args 使用该操作的请求字段。bind 的键是当前步骤的目标字段，值为 `{step:str,pointer:str}`，从已完成的前序步骤中按 JSON Pointer 直接读取该步骤的返回值，例如 `/id`。空指针读取整个值。

- 批次开始前校验步骤结构、操作名、字段、绑定来源和指针语法，禁止嵌套批次或引用后续步骤。涉及绑定值的参数约束在该步骤执行前用实际值校验。args 与 bind 不得写入同一字段。
- 步骤按序执行。返回值含逐项失败的操作视为该步骤失败，已完成的单项结果仍可检查。首个失败后停止后续步骤，并沿用失败操作的错误码与退出码。逐项操作仅返回 Batch 时，批次使用 `PARTIAL_FAILURE` 和退出码 1。`error.details` 保留原操作的错误详情，并附带 `completedSteps`、`failedStepId` 和已产生的 `failedStepData`。批次本身没有跨步骤事务，每步沿用该操作的原子性规则。
- 返回 `Job` 的步骤默认在任务获接受后完成该步骤，可绑定 `/id`。后续依赖任务业务结果时，在该步骤的 args 内设置 `waitMs`，并从 `/result` 取值。成功时返回 `{steps:[{id,data}]}`，顺序与请求一致。
- 能用单一业务操作完成的请求可直接提交，例如创建歌单时携带初始曲目，或用一次数据库事务保存多行。各模块的批量入口使用同样的步骤结构，跨模块通过管道或脚本组合。正文输出的 `--json` 和 `--select` 只作用于整个批次。
- 批次中的任一步需要桌面会话时，整个批次连接同一个桌面运行时。批次开始前检查执行目标，缺少桌面运行时会在任何步骤执行前返回 `DESKTOP_REQUIRED`。

## PowerShell 示例

文件列表可直接使用本地根目录。需要先打开项目时，可由上游将项目 ID 交给文件模块。

```powershell
nexusdesk file --action list --root 'C:/Work/Demo' --path 'docs' --json

nexusdesk project --action open --path 'C:/Work/Demo' --json |
    nexusdesk file --action list --stdin-bind 'projectId=/data/id' --path 'docs' --json
```

PowerShell 会启动管道下游。上游失败时标准输出为空，显式读取管道的下游在输入校验阶段退出。管道结束后的 `$LASTEXITCODE` 只反映最后一个原生命令。需要确认每步退出码时，分步保存结果。

```powershell
$project = nexusdesk project --action open --path 'C:/Work/Demo' --json
if ($LASTEXITCODE -ne 0) { throw '打开项目失败' }
$projectId = ($project | ConvertFrom-Json).data.id
nexusdesk search --action files --project-id $projectId --query 'TODO' --json
if ($LASTEXITCODE -ne 0) { throw '提交搜索任务失败' }
```

选用一个尚无 `docs` 子目录的本地根目录，把以下内容存为 UTF-8 的 `steps.json`。两步使用同一个本地根目录。第二步从第一步的返回值取得新建目录路径。

```json
{
  "steps": [
    {"id":"create","action":"create","args":{"root":"C:/Work/Demo","path":"docs","kind":"directory"}},
    {"id":"list","action":"list","args":{"root":"C:/Work/Demo"},"bind":{"path":{"step":"create","pointer":"/path"}}}
  ]
}
```

```powershell
nexusdesk file --action batch --request-file steps.json --json
nexusdesk document --action extract --path 'C:/Docs/manual.pdf' --output 'C:/Docs/manual.md' --wait-ms 120000 --json
```

等待超时后，从标准错误中的 JSON 读取 `error.details.job.id`，再执行 `nexusdesk job --action get --job-id <id> --json` 或 `nexusdesk job --action wait --job-id <id> --wait-ms 120000 --json`。Windows PowerShell 5.1 在管道中传含中文的 JSON 时，可临时将 `$OutputEncoding` 和 `[Console]::OutputEncoding` 设置为无 BOM 的 UTF-8，结束后恢复。

## 任务与桌面会话

表中返回 `Job` 的提交操作默认在受理后退出，可用 `--wait-ms <uint>` 等待完成，省略或传 0 表示只提交。正在运行的任务使用 `nexusdesk job --action wait` 等待，其默认时限为 30000 毫秒，显式等待时限必须大于 0。查询、取消操作按各自的表格定义返回当前状态。

等待成功仍返回 `Job`，业务结果位于 `data.result`。失败或取消返回退出码 1，等待超时为 `TIMED_OUT` 和退出码 124，Ctrl+C 中断等待为退出码 130。这些错误在任务已受理时通过 `error.details.job` 返回最近一次可用的 Job。超时和中断只结束当前等待，任务继续运行。通过同一 ID 可查询、继续等待或请求取消。

| 模块 | 操作 | 参数 | 返回 | 行为 |
| --- | --- | --- | --- | --- |
| `job` | `get` | `--job-id <id>` | `Job` | 查询状态、阶段、进度和结果 |
| `job` | `list` | `--state <jobState>` 可选<br>`--cursor <id>` 可选<br>`--limit <uint>` 默认 `50` | `Page<Job>` | 列出任务 |
| `job` | `wait` | `--job-id <id>`<br>`--wait-ms <uint>` 默认 `30000` | `Job` | 等待任务成功或报告失败、取消或超时 |
| `job` | `cancel` | `--job-id <id>` | `Job` | 发起取消并返回当前状态 |
| `job` | `events` | `--job-id <id>`<br>`--after <uint>` 默认 `0`<br>`--limit <uint>` 默认 `100` | `Page<Event>` | 读取任务进度与输出事件 |
| `desktop` | `list` | 无 | `Window[]` | 列出窗口及活动项目 |
| `desktop` | `tab-list` | `--window-id <id>`<br>`--kind <TabKind>` 可选 | `Tab[]` | 列出标签与分栏，可按标签类型过滤 |
| `desktop` | `tab-open` | `--window-id <id>`<br>`--kind <TabKind>`<br>`--value <str>` 可选<br>`--pane <{left/right}>` 可选 | `Tab` | 打开标签，网页与文件分别传网址或路径，设置可传分区名 |
| `desktop` | `tab-activate` | `--tab-id <id>` | `Tab` | 激活标签 |
| `desktop` | `tab-close` | `--tab-id <id>` | `Ack` | 关闭标签 |
| `desktop` | `tab-move` | `--tab-id <id>`<br>`--pane <{left/right}>`<br>`--index <uint>` 可选 | `Tab` | 移动标签或切换分栏 |
| `desktop` | `panel-set` | `--window-id <id>`<br>`--panel <{left/right/bottom}>`<br>`--visible <bool>`<br>`--width <{sidebar/full}>` 可选<br>`--size-px <uint>` 可选 | `Panel` | 调整面板，width 仅用于底部 |

## 音乐

| 模块 | 操作 | 参数 | 返回 | 行为 |
| --- | --- | --- | --- | --- |
| `music` | `search-online` | `--query <str>`<br>`--page <uint>` 默认 `1` | `Page<Track>` | 按歌曲、歌手或专辑搜索，复用当前在线来源，每页 30 首 |
| `music` | `library` | `--query <str>` 可选<br>`--cursor <id>` 可选<br>`--limit <uint>` 默认 `50` | `Page<Track>` | 列出本地歌曲与封面，可按标题、歌手或专辑过滤 |
| `music` | `import` | `--paths <path[]>` | `Job` | 批量复制音频并匹配同名封面，结果逐文件返回 |
| `music` | `download` | `--track-id <id>` | `Job` | 将在线歌曲保存到曲库，返回本地记录 |
| `music` | `delete` | `--track-id <id>` | `Ack` | 删除本地音频，歌单保留失效条目 |
| `music` | `reveal` | `--track-id <id>` | `Ack` | 在资源管理器中定位本地歌曲 |
| `music` | `cover` | `--track-id <id>` | `Asset` | 获取歌曲封面信息 |
| `music` | `lyrics` | `--track-id <id>` | `Lyrics` | 获取歌词文本与时间戳 |
| `music` | `chorus` | `--track-id <id>` | `Range` | 获取副歌区间，缺失时返回 available=false |
| `music` | `player` | `--tab-id <id>`<br>`--playing <bool>` 可选<br>`--track-id <id>` 可选<br>`--playlist-id <id>` 可选<br>`--source <{local/online/playlist}>` 可选<br>`--step <{previous/next}>` 可选<br>`--position-ms <uint>` 可选<br>`--volume <ratio>` 可选<br>`--muted <bool>` 可选<br>`--mode <{list/single/shuffle}>` 可选 | `Player` | 读取或更新播放器。选曲、切歌和播放规则见下文 |
| `music` | `player-list` | 无 | `{tabId,title,available}[]` | 发现当前窗口中的音乐标签，打开该标签可使用播放器 |
| `music` | `playlist-list` | 无 | `Playlist[]` | 列出歌单 |
| `music` | `playlist-get` | `--playlist-id <id>` | `Playlist` | 读取歌单及失效条目 |
| `music` | `playlist-create` | `--name <str>`<br>`--track-ids <id[]>` 可选 | `Playlist` | 原子创建歌单和初始条目。已有本地曲目按输入顺序加入，重复 ID 保留首次出现的条目，名称最长 60 字符 |
| `music` | `playlist-collect` | `--songs <str[]>`<br>`--name <str>`<br>`--interval-ms <uint>` 默认 `0`<br>`--random-ms <uint>` 默认 `0`<br>`--result-number <uint>` 默认 `1` | `Job` | 按输入顺序搜索并下载歌曲，成功后创建歌单并加入曲目 |
| `music` | `playlist-delete` | `--playlist-id <id>` | `Ack` | 删除歌单记录并保留歌曲文件 |
| `music` | `playlist-update` | `--playlist-id <id>`<br>`--add-track-ids <id[]>` 可选<br>`--remove-track-ids <id[]>` 可选 | `Playlist` | 原子更新歌单。至少提交一项，同一 ID 不得同时新增和移除。重复加入保留现有条目，可移除失效记录 |

播放器只传 `tabId` 时返回当前状态。音乐播放器的 `step` 与 `trackId`、`playlistId` 和 `source` 互斥。playlist 来源要求 `playlistId`，local 和 online 来源选曲时要求 `trackId`。仅传 trackId 时用当前播放器来源。选择曲目或切歌默认开始播放，可传 `playing:false` 覆盖。组合更新按选曲或切歌、设置播放位置及其他属性、切换播放状态的顺序应用。参数在更新前统一校验。

### 一条命令批量收藏

首版在线来源可用于搜索曲目元数据。CLI 播放和收藏使用本地录音。若当前来源缺少可核验的录音下载授权，`download` 可返回已有本地曲目，`playlist-collect` 可复用匹配的本地曲目。需要添加录音时，先用 `import` 导入有权使用的文件。

Codex 从图片识别出歌名后，按原顺序传入每个 `--songs`。知道歌手时，可将歌名和歌手写在同一个搜索词中。以下示例需将占位歌名换成实际可获取的曲目。

```powershell
nexusdesk music --action playlist-collect --wait-ms 120000 --name '图片里的 8 首歌' --interval-ms 2000 --random-ms 1000 --result-number 1 --songs '曲名 1' --songs '曲名 2' --songs '曲名 3' --songs '曲名 4' --songs '曲名 5' --songs '曲名 6' --songs '曲名 7' --songs '曲名 8' --json
```

- `--songs` 至少传入一个非空搜索词，`--name` 沿用创建歌单的名称规则，去除首尾空白后须为非空且最多 60 字符。也可通过 `--request-file` 或 `--stdin-json` 传入包含 `songs` 数组及 `name`、`intervalMs`、`randomMs`、`resultNumber` 字段的请求对象。
- `--result-number` 从 1 开始，默认取第 1 首。同一个序号应用于每个搜索词，按当前在线来源返回的顺序计数，必要时继续分页。结果不足时报告 `NOT_FOUND`。外部来源下载限公版录音，用户已授权访问的本地或已连接曲库可使用其中的录音。选中的录音不可获取时报告对应错误。
- 逐首完成搜索及下载，再启动下一首。第一首立即开始，从上一首处理完成到下一首开始搜索之间，等待 `intervalMs` 加上在 `[0, randomMs]` 毫秒内均匀抽取的整数，每次间隔独立抽取。两个参数均默认 `0`，最后一首之后直接提交歌单。遇到来源限流时遵守来源的重试要求。
- 已有对应的本地曲目时复用本地 ID。全部曲目处理成功后，一次写入新歌单和全部条目，沿用输入顺序。多个搜索词命中同一本地曲目时，歌单保留首次出现的条目，结果仍逐个列出搜索词及其匹配项。同名歌单通过各自的 ID 区分。
- 收藏任务成功时可从 `data.result.playlist.id` 取得新歌单 ID。首次处理失败即停止并保留已下载的曲目。失败任务的 `error.details` 在可用时包含已完成的 `items`、从 1 开始的 `failedIndex` 和 `query`。等待、超时和续查使用通用任务协议。


## 视频

| 模块 | 操作 | 参数 | 返回 | 行为 |
| --- | --- | --- | --- | --- |
| `video` | `library-list` | `--query <str>` 可选<br>`--cursor <id>` 可选<br>`--limit <uint>` 默认 `50` | `Page<Video>` | 按文件名过滤视频库 |
| `video` | `import` | `--paths <path[]>` | `Job` | 批量复制到视频库并返回逐文件结果 |
| `video` | `delete` | `--video-id <id>` | `Ack` | 删除视频和关联封面 |
| `video` | `reveal` | `--video-id <id>` | `Ack` | 在资源管理器中定位视频 |
| `video` | `tools` | 无 | `VideoTools` | 检查 yt-dlp、FFmpeg 和可用下载能力 |
| `video` | `download` | `--input <str>` | `Job` | 解析视频直链、分享文案或工具支持的链接，可用任务接口取消 |
| `video` | `convert-mkv` | `--path <path>` | `Job` | 执行 MKV 到 MP4 转换，可用任务接口取消 |
| `video` | `player` | `--tab-id <id>`<br>`--playing <bool>` 可选<br>`--video-id <id>` 可选<br>`--position-ms <uint>` 可选<br>`--volume <ratio>` 可选<br>`--muted <bool>` 可选<br>`--display <{normal/expanded/fullscreen}>` 可选 | `Player` | 读取或更新播放器。选片和播放规则见下文 |
| `video` | `player-list` | 无 | `{tabId,title,available}[]` | 发现当前窗口中的视频标签 |

从 `library-list` 或下载任务的 `data.result.id` 获取视频 ID。视频重命名后重新查询 ID。导入结果按输入顺序返回，已在视频库中的文件和同一次请求中的重复文件标记为 `skipped:true`。下载到视频库，发现同名文件时返回 `CONFLICT`。转换在源 MKV 所在目录生成 MP4，任务结果的 `path` 可用于后续导入。视频支持同模块 `batch`。

视频播放器只传 `tabId` 时读状态。修改前请激活对应视频标签。指定视频默认播放，可用 `playing:false` 覆盖。positionMs、volume、muted 和 display 可以在同一次请求中设置，先选片，再更新属性和播放状态。`fullscreen` 使用视频播放器的窗口内全屏。

```powershell
& $env:NEXUSDESK_CLI video --action library-list --query '演示' --json | ForEach-Object { $_ }
& $env:NEXUSDESK_CLI video --action player-list --json | ForEach-Object { $_ }
& $env:NEXUSDESK_CLI video --action import --paths 'C:/Media/demo.mp4' --wait-ms 30000 --json | ForEach-Object { $_ }
```

## 导航、浏览器与云同步

| 模块 | 操作 | 参数 | 返回 | 行为 |
| --- | --- | --- | --- | --- |
| `navigation` | `categories` | `--include-proxy <bool>` 默认 `false` | `Category[]` | 列出内置分类和我的导航 |
| `navigation` | `site-list` | `--category-id <id>` 可选<br>`--query <str>` 可选<br>`--include-proxy <bool>` 默认 `false` | `Site[]` | 浏览或筛选站点，匹配分类名称与站点信息 |
| `navigation` | `site-open` | `--site-id <id>`<br>`--window-id <id>`<br>`--tab-id <id>` 可选<br>`--new-tab <bool>` 默认 `false` | `Tab` | 打开导航站点，新标签时省略 tab-id |
| `navigation` | `engines` | `--search-type <id>` 可选 | `Engine[]` | 列出搜索类型及搜索引擎 ID |
| `navigation` | `search` | `--query <str>`<br>`--search-type <id>`<br>`--engine-ids <id[]>`<br>`--window-id <id>` 可选 | `SearchLink[]` | 生成各引擎的结果地址，传 window-id 时逐个打开 |
| `navigation` | `proxy-set` | `--visible <bool>` | `Ack` | 设置需代理站点的显示偏好 |
| `navigation` | `site-save` | `--site <SiteInput>` | `Site` | 创建或编辑可修改的导航站点 |
| `navigation` | `site-delete` | `--site-id <id>` | `Ack` | 删除自定义导航条目 |
| `navigation` | `icon-fetch` | `--url <url>` | `Asset` | 获取站点图标 |
| `browser` | `open` | `--window-id <id>`<br>`--url <url>`<br>`--tab-id <id>` 可选 | `Tab` | 打开网址或域名，省略 tab-id 时新建标签 |
| `browser` | `back` | `--tab-id <id>` | `Tab` | 后退 |
| `browser` | `forward` | `--tab-id <id>` | `Tab` | 前进 |
| `browser` | `reload` | `--tab-id <id>` | `Tab` | 刷新 |
| `browser` | `home` | `--tab-id <id>` | `Tab` | 返回导航页 |
| `browser` | `bookmark-save` | `--tab-id <id>`<br>`--site <SiteInput>` 可选 | `Site` | 收藏当前页或编辑对应书签，省略字段时取页面信息 |
| `browser` | `bookmark-remove` | `--tab-id <id>` | `Ack` | 移除当前页的导航书签 |
| `browser` | `extension-store` | `--window-id <id>`<br>`--store <{chrome/edge}>` | `Tab` | 打开扩展商店 |
| `browser` | `extension-list` | `--query <str>` 可选 | `Extension[]` | 查看与查找已安装扩展 |
| `browser` | `extension-install` | `--tab-id <id>` | `Job` | 接续当前商店详情页的安装操作 |
| `browser` | `extension-open` | `--extension-id <id>`<br>`--view <{popup/options}>`<br>`--window-id <id>` | `Tab` | 打开扩展界面或设置 |
| `browser` | `extension-remove` | `--extension-id <id>` | `Ack` | 移除扩展 |
| `browser` | `download-list` | 无 | `Download[]` | 列出下载及进度 |
| `browser` | `download-cancel` | `--download-id <id>` | `Download` | 取消下载 |
| `browser` | `download-reveal` | `--download-id <id>` | `Ack` | 定位已下载文件 |
| `browser` | `download-dismiss` | `--download-id <id>` | `Ack` | 清除完成提示 |
| `browser` | `password-stats` | 无 | `PasswordStats` | 返回站点与条目数 |
| `browser` | `password-import` | `--path <path>` | `Job` | 导入 Chrome 格式 CSV |
| `browser` | `password-export` | `--output <path>` | `Job` | 输出兼容 Chrome 的明文 CSV，结果返回文件路径与统计 |
| `browser` | `password-accounts` | `--tab-id <id>` | `Account[]` | 列出当前完整域名匹配的账号标识 |
| `browser` | `password-fill` | `--tab-id <id>`<br>`--account-id <id>` | `Ack` | 将所选账号填入当前登录表单 |
| `sync` | `status` | 无 | `SyncStatus` | 查看仓库、连接、最近同步与冲突状态 |
| `sync` | `connect` | `--provider <{github/gitlab/gitee}>`<br>`--repository <str>` 可选<br>`--token-ref <str>` 可选 | `Job` | 连接私有仓库并首次合并，GitHub 可省略仓库 |
| `sync` | `run` | `--scopes <{navigation/logical/graph}[]>` 可选 | `Job` | 触发所选范围的同步 |
| `sync` | `disconnect` | 无 | `SyncStatus` | 断开连接并保留本机配置 |

## 项目、文件与搜索

| 模块 | 操作 | 参数 | 返回 | 行为 |
| --- | --- | --- | --- | --- |
| `project` | `list` | 无 | `Project[]` | 列出运行中的项目 |
| `project` | `recent` | `--query <str>` 可选 | `Project[]` | 查看或过滤最近打开的项目 |
| `project` | `recent-remove` | `--path <path>` | `Ack` | 移除最近记录 |
| `project` | `create` | `--path <path>`<br>`--init-git <bool>` 默认 `false`<br>`--window-id <id>` 可选 | `Project` | 创建项目，传 window-id 时在该窗口打开 |
| `project` | `open` | `--path <path>`<br>`--window-id <id>` 可选 | `Project` | 打开目录，省略 window-id 时使用新窗口 |
| `project` | `close` | `--window-id <id>` | `Ack` | 关闭当前项目 |
| `project` | `snapshot-open` | `--repo <path>`<br>`--revision <str>` | `Project` | 在独立窗口打开只读 Git 快照 |
| `project` | `index-refresh` | `--project-id <id>` | `Job` | 重新同步项目索引，应用监听和忽略配置 |
| `file` | `list` | `--project-id <id>` 或 `--root <path>`<br>`--path <path>` 可选<br>`--cursor <id>` 可选<br>`--limit <uint>` 默认 `100`<br>`--refresh <bool>` 默认 `false` | `Page<FileEntry>` | 浏览物理文件树，省略路径从根目录开始 |
| `file` | `stat` | `--project-id <id>` 或 `--root <path>`<br>`--path <path>` | `FileEntry` | 检查路径是否存在及类型 |
| `file` | `read` | `--project-id <id>` 或 `--root <path>`<br>`--path <path>`<br>`--format <{text/base64}>` 默认 `text`<br>`--encoding <TextEncoding>` 可选<br>`--line-ending <LineEnding>` 可选<br>`--max-bytes <uint>` 可选 | `FileContent` | 读取文本或二进制及版本，超限返回错误 |
| `file` | `write` | `--project-id <id>` 或 `--root <path>`<br>`--path <path>`<br>`--content <str>`<br>`--format <{text/base64}>` 默认 `text`<br>`--encoding <TextEncoding>` 可选<br>`--line-ending <LineEnding>` 可选<br>`--expected-version <id>` 可选<br>`--overwrite <bool>` 默认 `false` | `FileContent` | 写入内容，覆盖已有文件需提供预期版本，显式 overwrite 可跳过版本比对 |
| `file` | `create` | `--project-id <id>` 或 `--root <path>`<br>`--path <path>`<br>`--kind <{file/directory}>` | `FileEntry` | 新建文件或目录 |
| `file` | `rename` | `--project-id <id>` 或 `--root <path>`<br>`--path <path>`<br>`--name <str>` | `FileEntry` | 在原目录内重命名 |
| `file` | `copy` | `--project-id <id>` 或 `--root <path>`<br>`--paths <path[]>`<br>`--destination <path>` | `Batch` | 复制项目内文件 |
| `file` | `import` | `--project-id <id>` 或 `--root <path>`<br>`--paths <path[]>`<br>`--destination <path>` | `Batch` | 将外部文件复制进项目 |
| `file` | `move` | `--project-id <id>` 或 `--root <path>`<br>`--paths <path[]>`<br>`--destination <path>` | `Batch` | 移动文件或目录 |
| `file` | `delete` | `--project-id <id>` 或 `--root <path>`<br>`--paths <path[]>` | `Batch` | 删除文件或目录 |
| `file` | `undo` | `--project-id <id>` 或 `--root <path>`<br>`--operation-id <id>` | `Batch` | 撤销仍可恢复的文件操作 |
| `file` | `reveal` | `--project-id <id>` 或 `--root <path>`<br>`--path <path>` | `Ack` | 在资源管理器中定位文件或目录 |
| `file` | `clipboard-copy` | `--project-id <id>`<br>`--paths <path[]>`<br>`--cut <bool>` 默认 `false` | `Ack` | 复制或剪切文件到系统剪贴板 |
| `file` | `clipboard-paste` | `--project-id <id>`<br>`--destination <path>` | `Batch` | 将剪贴板文件复制或移动到目标目录 |
| `file` | `clipboard-path` | `--project-id <id>`<br>`--path <path>` | `Ack` | 复制文件路径到剪贴板 |
| `file` | `links` | `--project-id <id>`<br>`--path <path>` | `Links` | 查询文件出链和反向关联 |
| `file` | `history-list` | `--project-id <id>`<br>`--path <path>`<br>`--cursor <id>` 可选<br>`--limit <uint>` 默认 `50` | `Page<Version>` | 列出本地文本历史 |
| `file` | `history-read` | `--project-id <id>`<br>`--path <path>`<br>`--version-id <id>` | `FileContent` | 读历史内容 |
| `file` | `history-compare` | `--project-id <id>`<br>`--path <path>`<br>`--version-id <id>` | `Diff` | 比较历史与当前内容 |
| `file` | `history-restore` | `--project-id <id>`<br>`--path <path>`<br>`--version-id <id>`<br>`--expected-version <id>` | `FileContent` | 恢复历史版本并保留当前版本记录 |
| `search` | `files` | `--project-id <id>`<br>`--query <str>`<br>`--scope <{physical/logical/graph}>` 默认 `physical`<br>`--path <path>` 可选<br>`--category-id <id>` 可选<br>`--extensions <str[]>` 可选<br>`--match <{all/name/content}>` 默认 `all`<br>`--regex <bool>` 默认 `false`<br>`--case-sensitive <bool>` 默认 `false`<br>`--whole-word <bool>` 默认 `false`<br>`--include-ignored <bool>` 默认 `false`<br>`--limit <uint>` 默认 `50` | `Job` | 搜索文件名和正文，可取消，返回路径与命中位置 |
| `search` | `recent` | `--project-id <id>`<br>`--query <str>` 可选<br>`--limit <uint>` 默认 `50` | `FileEntry[]` | 按名称或路径筛选最近文件 |

对本地文件，`--root` 使用绝对目录并按该目录解析相对路径，适用于表中显式声明的操作。工作区索引、历史和剪贴板操作使用 `--project-id`。撤销时使用执行原操作时的项目 ID 或同一本地根目录，并传入返回的 `operationId`。

文本读取默认自动检测编码并保留原换行。显式 `encoding` 指定解码方式，`lineEnding` 可规范化返回的文本。文本写入默认沿用已有文件编码，新文件默认 UTF-8。写入默认使用提交内容中的换行，可用 `lineEnding` 统一换行。版本对应实际文件字节，读取时的文本转换不改变版本。base64 模式仅处理原始字节，传入编码或换行选项会返回 `INVALID_ARGUMENT`。

## 分区与文件编辑

| 模块 | 操作 | 参数 | 返回 | 行为 |
| --- | --- | --- | --- | --- |
| `partition` | `list` | `--project-id <id>`<br>`--kind <{logical/graph}>` | `Category[]` | 列出分区分类 |
| `partition` | `category-get` | `--project-id <id>`<br>`--kind <{logical/graph}>`<br>`--category-id <id>`<br>`--path <path>` 可选 | `Category` | 读取分类与关联目录内容 |
| `partition` | `category-create` | `--project-id <id>`<br>`--kind <{logical/graph}>`<br>`--name <str>` | `Category` | 创建分类 |
| `partition` | `category-rename` | `--project-id <id>`<br>`--kind <{logical/graph}>`<br>`--category-id <id>`<br>`--name <str>` | `Category` | 重命名分类 |
| `partition` | `category-delete` | `--project-id <id>`<br>`--kind <{logical/graph}>`<br>`--category-id <id>` | `Ack` | 删除分类及其关联记录 |
| `partition` | `link` | `--project-id <id>`<br>`--kind <{logical/graph}>`<br>`--category-id <id>`<br>`--paths <path[]>` | `Category` | 关联文件或目录，按分区规则校验 |
| `partition` | `unlink` | `--project-id <id>`<br>`--kind <{logical/graph}>`<br>`--category-id <id>`<br>`--paths <path[]>` | `Category` | 移除关联，支持清理失效项 |
| `partition` | `category-terminal` | `--project-id <id>`<br>`--kind <{logical/graph}>`<br>`--category-id <id>`<br>`--window-id <id>`<br>`--tool-id <id>` 可选 | `Terminal` | 在分类关联的终端工作目录启动会话 |
| `tree` | `parse` | `--project-id <id>`<br>`--path <path>` | `Tree` | 解析 .tree 的层级、备注及源码位置 |
| `tree` | `reverse` | `--project-id <id>`<br>`--path <path>`<br>`--node-id <id>`<br>`--category-id <id>` 可选 | `Tree` | 查看同名节点来源和反向生成树 |
| `tree` | `edit` | `--project-id <id>`<br>`--path <path>`<br>`--expected-version <id>`<br>`--edit <TreeEdit>` | `Tree` | 添加、编辑、移动或删除节点与子树 |
| `tree` | `view` | `--tab-id <id>`<br>`--view <{source/preview/split}>`<br>`--node-id <id>` 可选<br>`--zoom <num>` 可选<br>`--fit <bool>` 可选<br>`--minimap <bool>` 可选 | `Tab` | 切换图形视图、定位节点、缩放及显示小地图 |
| `editor` | `view` | `--tab-id <id>`<br>`--view <{source/preview/split}>` | `Tab` | 切换支持的标签视图 |
| `editor` | `selection` | `--tab-id <id>`<br>`--range <TextRange>` | `Tab` | 定位并选择文本，空范围可放置光标 |
| `editor` | `operation` | `--tab-id <id>`<br>`--operation <{undo/redo/copy/cut/paste/duplicate-line/delete-line/move-up/move-down/expand-selection/insert-line/indent/outdent/toggle-comment}>` | `Tab` | 作用于当前编辑器选择或光标 |
| `editor` | `format` | `--tab-id <id>`<br>`--range <TextRange>` 可选 | `Tab` | 格式化选区或整份文件 |
| `editor` | `find` | `--tab-id <id>`<br>`--query <str>`<br>`--regex <bool>` 默认 `false`<br>`--case-sensitive <bool>` 默认 `false`<br>`--whole-word <bool>` 默认 `false` | `TextRange[]` | 查找当前文件的匹配位置 |
| `editor` | `replace` | `--tab-id <id>`<br>`--query <str>`<br>`--replacement <str>`<br>`--all <bool>` 默认 `false`<br>`--regex <bool>` 默认 `false`<br>`--case-sensitive <bool>` 默认 `false`<br>`--whole-word <bool>` 默认 `false` | `Ack` | 替换当前匹配或全部匹配 |
| `editor` | `file-format` | `--tab-id <id>`<br>`--reload-encoding <TextEncoding>` 可选<br>`--encoding <TextEncoding>` 可选<br>`--line-ending <LineEnding>` 可选 | `FileContent` | 以指定编码重新读取，或调整当前缓冲区的保存编码或换行。重新读取与调整格式互斥，至少传一项。缓冲区有未保存更改时，重新读取返回 `CONFLICT` |
| `editor` | `save` | `--tab-id <id>` | `FileContent` | 保存当前缓冲区 |
| `editor` | `conflict` | `--tab-id <id>`<br>`--resolution <{compare/reload/overwrite}>` | `EditorConflict` | 查看差异、加载磁盘版本或覆盖保存 |
| `markdown` | `render` | `--project-id <id>`<br>`--path <path>`<br>`--source <str>` 可选 | `Rendered` | 渲染 Markdown 并解析相对资源，省略 source 时读文件 |
| `markdown` | `link-complete` | `--project-id <id>`<br>`--path <path>`<br>`--query <str>` | `Link[]` | 查询 Wiki 链接候选 |
| `markdown` | `asset-import` | `--project-id <id>`<br>`--path <path>`<br>`--asset <path>` | `Asset` | 导入附件并返回可插入的相对引用 |
| `markdown` | `table-insert` | `--tab-id <id>`<br>`--rows <uint>`<br>`--columns <uint>` | `Tab` | 在光标处插入表格 |
| `markdown` | `list-renumber` | `--tab-id <id>` | `Tab` | 对光标所在区域按层级重新编号 |
| `preview` | `html-start` | `--project-id <id>`<br>`--path <path>`<br>`--root <path>` 可选 | `Preview` | 启动本地 HTML 预览并返回地址 |
| `preview` | `html-stop` | `--preview-id <id>` | `Ack` | 关闭预览服务 |
| `preview` | `image-open` | `--window-id <id>`<br>`--path <path>` | `Tab` | 打开图片或 SVG，SVG 可用编辑器切换模式 |
| `document` | `preview-prepare` | `--path <path>` | `Job` | 准备 PDF 或 Office 预览，按需转换并返回预览文件 |
| `document` | `preview-open` | `--window-id <id>`<br>`--path <path>` | `Tab` | 打开文档预览 |
| `document` | `page` | `--tab-id <id>`<br>`--page <uint>` 可选<br>`--zoom <num>` 可选<br>`--fit-width <bool>` 可选 | `DocumentView` | 定位页面或改变缩放，至少传一项 |
| `document` | `sheets` | `--path <path>` | `Sheet[]` | 列出工作表 |
| `document` | `sheet-read` | `--path <path>`<br>`--sheet <str>`<br>`--query <str>` 可选<br>`--offset <uint>` 默认 `0`<br>`--limit <uint>` 默认 `200` | `SheetRows` | 读取工作表指定范围，可按关键词筛选 |
| `document` | `extract` | `--path <path>`<br>`--output <path>` 可选<br>`--ocr <bool>` 默认 `false` | `Job` | 提取 Markdown，OCR 模式可取消 |

## SQLite 与 HTTP

| 模块 | 操作 | 参数 | 返回 | 行为 |
| --- | --- | --- | --- | --- |
| `database` | `open` | `--path <path>`<br>`--read-only <bool>` 默认 `false` | `Database` | 打开本地 SQLite 会话 |
| `database` | `tables` | `--database-id <id>` | `Table[]` | 列出表信息 |
| `database` | `rows` | `--database-id <id>`<br>`--table <str>`<br>`--page <uint>` 默认 `1`<br>`--page-size <uint>` 默认 `200` | `Rows` | 分页读表数据和版本 |
| `database` | `save` | `--database-id <id>`<br>`--table <str>`<br>`--expected-version <id>`<br>`--changes <RowChange[]>` | `Ack` | 在一个事务中保存新增、更新与删除 |
| `database` | `query` | `--database-id <id>`<br>`--sql <str>`<br>`--write <bool>` 默认 `false` | `Rows` | 执行单条 SQL，write=true 允许写入 |
| `database` | `close` | `--database-id <id>` | `Ack` | 关闭会话 |
| `http` | `parse` | `--project-id <id>`<br>`--path <path>` | `HttpRequest[]` | 按文件顺序读取请求定义，可用 `--stdin-bind 'request=/data/0'` 绑定第一条请求 |
| `http` | `curl-parse` | `--curl <str>` | `HttpRequest` | 转换 cURL 文本为请求定义 |
| `http` | `send` | `--request <HttpRequest>` 或 `--project-id <id>` 与 `--path <path>`<br>`--request-index <uint>` 默认 `0`，仅用于文件输入 | `Job` | 向指定端点发送请求，结果含状态、响应头、耗时及正文引用 |
| `http` | `response-read` | `--job-id <id>`<br>`--view <{raw/json/text/preview}>` 默认 `raw` | `HttpResponse` | 查看返回内容或预览元数据 |
| `http` | `response-extract` | `--job-id <id>`<br>`--extract <Extraction>` | `Extracted[]` | 提取 JSON 中的 Base64、SSE 或 NDJSON 流式字段 |
| `http` | `template-list` | 无 | `HttpTemplate[]` | 列出流式提取模板 |

## Git 与终端

| 模块 | 操作 | 参数 | 返回 | 行为 |
| --- | --- | --- | --- | --- |
| `git` | `detect` | `--path <path>` | `Repository[]` | 检测 Git 与项目内仓库 |
| `git` | `init` | `--path <path>` | `Repository` | 初始化仓库 |
| `git` | `clone` | `--url <str>`<br>`--destination <path>`<br>`--branch <str>` 可选<br>`--credential-ref <str>` 可选 | `Job` | 克隆仓库，可取消 |
| `git` | `status` | `--repo <path>` | `GitStatus` | 读取工作区、暂存区、冲突和落后数量 |
| `git` | `fetch` | `--repo <path>` | `Job` | 获取远程更新 |
| `git` | `pull` | `--repo <path>` | `Job` | 拉取并报告是否出现冲突 |
| `git` | `push` | `--repo <path>` | `Job` | 推送当前分支 |
| `git` | `stage` | `--repo <path>`<br>`--paths <path[]>` | `GitStatus` | 暂存文件 |
| `git` | `unstage` | `--repo <path>`<br>`--paths <path[]>` | `GitStatus` | 取消暂存 |
| `git` | `ignore` | `--repo <path>`<br>`--path <path>` | `Ack` | 将文件加入忽略 |
| `git` | `revert` | `--repo <path>`<br>`--paths <path[]>` | `Batch` | 还原文件改动 |
| `git` | `revert-undo` | `--repo <path>`<br>`--operation-id <id>` | `Batch` | 撤销可恢复的还原操作 |
| `git` | `commit` | `--repo <path>`<br>`--message <str>` | `Commit` | 提交暂存内容 |
| `git` | `commit-undo` | `--repo <path>`<br>`--revision <str>`<br>`--mode <{local/pushed}>` | `Commit` | 按当前分支和提交状态执行撤销 |
| `git` | `commit-restore` | `--repo <path>`<br>`--revision <str>` | `Commit` | 恢复已推送提交的撤销 |
| `git` | `log` | `--repo <path>`<br>`--path <path>` 可选<br>`--cursor <id>` 可选<br>`--limit <uint>` 默认 `50` | `Page<Commit>` | 查看仓库或单文件历史 |
| `git` | `revision-files` | `--repo <path>`<br>`--revision <str>` | `FileEntry[]` | 列出提交快照中的文件 |
| `git` | `revision-changes` | `--repo <path>`<br>`--revision <str>` | `GitChange[]` | 列出提交涉及的路径及变更类型 |
| `git` | `diff` | `--repo <path>`<br>`--path <path>` 可选<br>`--view <{worktree/staged/revision/range}>`<br>`--revision <str>` 可选<br>`--base <str>` 可选<br>`--image <bool>` 默认 `false` | `Diff` | 比较工作区或暂存区，revision 比较提交与第一父提交，range 需 base 与 revision |
| `git` | `diff-save` | `--repo <path>`<br>`--path <path>`<br>`--side <{worktree/index}>`<br>`--content <str>`<br>`--expected-version <id>` | `GitStatus` | 保存差异编辑中的文本 |
| `git` | `conflict-get` | `--repo <path>`<br>`--path <path>` | `EditorConflict` | 读取基准、本地和远程版本 |
| `git` | `conflict-resolve` | `--repo <path>`<br>`--path <path>`<br>`--choice <{ours/theirs/content}>`<br>`--content <str>` 可选 | `GitStatus` | 使用指定版本或提交编辑后的内容 |
| `git` | `merge-finish` | `--repo <path>`<br>`--message <str>` 可选 | `Commit` | 完成合并 |
| `git` | `merge-abort` | `--repo <path>` | `GitStatus` | 中止合并 |
| `terminal` | `tools` | 无 | `TerminalTool[]` | 列出已配置的工具 |
| `terminal` | `tool-save` | `--tool <TerminalToolInput>` | `TerminalTool` | 新增或更新工具名称和启动设置 |
| `terminal` | `tool-delete` | `--tool-id <id>` | `Ack` | 移除工具配置 |
| `terminal` | `start` | `--cwd <path>`<br>`--tool-id <id>` 可选<br>`--window-id <id>` 可选 | `Terminal` | 启动本地终端，绑定窗口时在底部面板显示 |
| `terminal` | `list` | `--window-id <id>` 可选 | `Terminal[]` | 列出可访问的终端会话 |
| `terminal` | `output` | `--terminal-id <id>`<br>`--after <uint>` 默认 `0`<br>`--limit <uint>` 默认 `100` | `Page<Event>` | 读取输出事件 |
| `terminal` | `history-list` | `--query <str>` 可选<br>`--cursor <id>` 可选<br>`--limit <uint>` 默认 `50` | `Page<HistoryItem>` | 筛选已保存的命令历史 |
| `terminal` | `history-delete` | `--history-id <id>` | `Ack` | 删除命令历史 |
| `terminal` | `write` | `--terminal-id <id>`<br>`--text <str>`<br>`--submit <bool>` 默认 `false` | `Ack` | 写入现有会话，可提交用户明确提供的命令 |
| `terminal` | `resize` | `--terminal-id <id>`<br>`--columns <uint>`<br>`--rows <uint>` | `Terminal` | 调整终端尺寸 |
| `terminal` | `close` | `--terminal-id <id>` | `Ack` | 结束终端会话 |

## SFTP 与安卓

| 模块 | 操作 | 参数 | 返回 | 行为 |
| --- | --- | --- | --- | --- |
| `sftp` | `connections` | 无 | `SftpTarget[]` | 列出已保存连接及凭据引用状态 |
| `sftp` | `probe` | `--host <str>`<br>`--port <uint>` 默认 `22` | `HostKey` | 读取 SSH 主机指纹 |
| `sftp` | `connect` | `--host <str>`<br>`--port <uint>` 默认 `22`<br>`--username <str>`<br>`--credential-ref <str>`<br>`--fingerprint <str>`<br>`--save <bool>` 默认 `false`<br>`--window-id <id>` 可选 | `SftpSession` | 校验已核对指纹并连接，可绑定工作区 |
| `sftp` | `reconnect` | `--session-id <id>`<br>`--fingerprint <str>` 可选 | `SftpSession` | 重新连接，指纹变化时重新核对 |
| `sftp` | `list` | `--session-id <id>`<br>`--path <path>` 可选 | `FileEntry[]` | 列出远端目录，默认 / |
| `sftp` | `read` | `--session-id <id>`<br>`--path <path>` | `FileContent` | 读远端文本 |
| `sftp` | `write` | `--session-id <id>`<br>`--path <path>`<br>`--content <str>` | `Ack` | 写入远端文本 |
| `sftp` | `create` | `--session-id <id>`<br>`--path <path>`<br>`--kind <{file/directory}>` | `Ack` | 新建远端文件或目录 |
| `sftp` | `rename` | `--session-id <id>`<br>`--path <path>`<br>`--name <str>` | `Ack` | 重命名远端条目 |
| `sftp` | `delete` | `--session-id <id>`<br>`--paths <path[]>` | `Batch` | 删除远端条目 |
| `sftp` | `terminal-start` | `--session-id <id>`<br>`--window-id <id>` 可选 | `Terminal` | 启动或获取 SSH Shell，通过 terminal 子命令读写 |
| `sftp` | `disconnect` | `--session-id <id>` | `Ack` | 关闭远端会话 |
| `android` | `devices` | `--refresh <bool>` 默认 `false` | `Device[]` | 读取设备与授权状态，按需刷新 |
| `android` | `wifi` | `--device-id <id>` | `Job` | 从已授权 USB 切换到 Wi-Fi |
| `android` | `task-list` | `--device-id <id>` | `AndroidTask[]` | 列出设备最近任务及当前关联的副屏 |
| `android` | `display-list` | `--device-id <id>` | `AndroidDisplay[]` | 列出设备当前的独立副屏 |
| `android` | `display-open` | `--device-id <id>`<br>`--task-id <id>` | `AndroidDisplay` | 从最近任务打开独立副屏。已有副屏时返回现有记录。受系统保护的任务返回 `FORBIDDEN` |
| `android` | `display-activate` | `--display-id <id>` | `AndroidDisplay` | 唤起已有副屏窗口 |
| `android` | `display-close` | `--display-id <id>` | `Ack` | 关闭指定副屏 |
| `android` | `mirror-start` | `--device-id <id>`<br>`--tab-id <id>`<br>`--max-size <uint>` 可选<br>`--video-transport <{auto/ipc}>` 可选 | `Job` | 启动投屏，返回 mirror-id，连接过程可取消 |
| `android` | `mirror-status` | `--mirror-id <id>` | `Mirror` | 查询投屏和音频状态 |
| `android` | `mirror-stop` | `--mirror-id <id>` | `Ack` | 断开投屏 |
| `android` | `mirror-display` | `--mirror-id <id>`<br>`--fullscreen <bool>` 可选<br>`--screen-on <bool>` 可选<br>`--stay-awake <bool>` 可选 | `Mirror` | 设置桌面全屏、手机屏幕电源或保持唤醒，至少传一项 |
| `android` | `mirror-control` | `--mirror-id <id>`<br>`--input <AndroidInput>` | `Ack` | 发送点击、滑动、键盘或文字操作 |
| `android` | `mirror-audio` | `--mirror-id <id>`<br>`--enabled <bool>`<br>`--route <{desktop/phone/both}>` 可选 | `Mirror` | 控制投屏音频及输出目标 |
| `android` | `tab-audio-start` | `--device-id <id>`<br>`--tab-id <id>` | `Job` | 将兼容标签页音频输出到设备，返回 audio-id |
| `android` | `tab-audio-stop` | `--audio-id <id>` | `Ack` | 停止标签页音频 |
| `android` | `alert-play` | `--device-id <id>` | `Ack` | 播放设备提示音 |
| `android` | `file-list` | `--device-id <id>`<br>`--path <path>` | `FileEntry[]` | 列出设备目录 |
| `android` | `file-read` | `--device-id <id>`<br>`--path <path>`<br>`--format <{text/base64}>` 默认 `text` | `FileContent` | 读取设备文本或图片内容 |
| `android` | `file-mkdir` | `--device-id <id>`<br>`--path <path>` | `Ack` | 创建设备目录 |
| `android` | `file-rename` | `--device-id <id>`<br>`--path <path>`<br>`--name <str>` | `Ack` | 在原目录内重命名设备上的文件或目录 |
| `android` | `file-copy` | `--device-id <id>`<br>`--path <path>`<br>`--destination <path>` | `Ack` | 复制设备文件 |
| `android` | `file-move` | `--device-id <id>`<br>`--paths <path[]>`<br>`--destination <path>` | `Batch` | 移动同设备文件 |
| `android` | `file-delete` | `--device-id <id>`<br>`--paths <path[]>` | `Batch` | 删除设备条目 |
| `android` | `file-upload` | `--device-id <id>`<br>`--paths <path[]>`<br>`--destination <path>` | `Job` | 上传本地文件到设备 |
| `android` | `file-download` | `--device-id <id>`<br>`--paths <path[]>`<br>`--destination <path>` | `Job` | 下载设备文件到本地 |

## AI 对话与 Codex

| 模块 | 操作 | 参数 | 返回 | 行为 |
| --- | --- | --- | --- | --- |
| `chat` | `send` | `--prompt <str>`<br>`--conversation-id <id>` 可选<br>`--api-url <url>` 可选<br>`--api-key-ref <str>` 可选<br>`--model <str>` 可选<br>`--format <{responses/chat}>` 默认 `responses` | `Job` | 发送文字，结果返回 conversationId 与消息，事件提供流式回复 |
| `chat` | `image` | `--prompt <str>`<br>`--conversation-id <id>` 可选<br>`--references <AssetRef[]>` 可选<br>`--size <{auto/1024x1024/1536x1024/1024x1536}>` 默认 `auto`<br>`--api-url <url>` 可选<br>`--api-key-ref <str>` 可选<br>`--model <str>` 可选 | `Job` | 生成或修改图片，最多 4 张 PNG、JPEG 或 WebP 参考图 |
| `chat` | `history-list` | `--query <str>` 可选<br>`--cursor <id>` 可选<br>`--limit <uint>` 默认 `50` | `Page<Conversation>` | 查看保存的会话 |
| `chat` | `history-get` | `--history-id <id>` | `Conversation` | 读取已保存消息 |
| `chat` | `history-load` | `--history-id <id>`<br>`--tab-id <id>` 可选 | `Conversation` | 从历史启动新会话，可加载到标签 |
| `chat` | `history-save` | `--conversation-id <id>`<br>`--message-ids <id[]>`<br>`--name <str>` 可选 | `Conversation` | 按消息选择保存对话 |
| `chat` | `history-rename` | `--history-id <id>`<br>`--name <str>` | `Conversation` | 重命名保存记录 |
| `chat` | `history-delete` | `--history-id <id>` | `Ack` | 删除保存记录 |
| `chat` | `new` | `--tab-id <id>` 可选 | `Conversation` | 开始空白对话 |
| `chat` | `branch` | `--conversation-id <id>`<br>`--message-id <id>` | `Conversation` | 先保存当前快照，再从指定回复分支 |
| `chat` | `copy` | `--conversation-id <id>`<br>`--message-id <id>`<br>`--kind <{text/image}>`<br>`--image-index <uint>` 默认 `0` | `Ack` | 将回复文字或图片复制到剪贴板 |
| `codex` | `start` | `--window-id <id>`<br>`--cwd <path>` 可选<br>`--profile-id <id>` 可选<br>`--browser-tab-id <id>` 可选 | `Terminal` | 启动 Codex CLI，可绑定当前网页并返回 bindingId |
| `codex` | `new` | `--terminal-id <id>`<br>`--keep-page <bool>` 默认 `true` | `Terminal` | 开始新会话，可保留原绑定网页 |
| `codex` | `stop` | `--terminal-id <id>` | `Ack` | 结束 Codex 会话 |
| `codex` | `commit-draft` | `--repo <path>`<br>`--profile-id <id>` 可选 | `Job` | 根据 Git 变更生成提交说明草稿 |
| `codex` | `review` | `--repo <path>`<br>`--revision <str>` 可选<br>`--commit-changes <bool>` 默认 `false`<br>`--prompt <str>` 可选<br>`--window-id <id>` | `Job` | 发起指定提交或最新提交的审核，可提交当前改动后审核 |
| `codex` | `request-list` | `--terminal-id <id>` 可选<br>`--cursor <id>` 可选<br>`--limit <uint>` 默认 `50` | `Page<RequestSummary>` | 列出请求状态、耗时及工具续接间隔 |
| `codex` | `request-get` | `--request-id <id>`<br>`--include-body <bool>` 默认 `false` | `RequestDetail` | 查看请求和响应详情 |
| `codex` | `request-clear` | `--window-id <id>` | `Ack` | 清空面板记录 |
| `codex` | `export-markdown` | `--output <path>`<br>`--request-ids <id[]>` 可选 | `Job` | 导出请求 Markdown，按用户请求整理 |
| `codex` | `export-logs` | `--output <path>`<br>`--terminal-id <id>` 可选 | `Job` | 将相关代理日志、Codex 会话与应用日志汇总为 ZIP |

## 截图、语音与设置

| 模块 | 操作 | 参数 | 返回 | 行为 |
| --- | --- | --- | --- | --- |
| `capture` | `start` | `--window-id <id>` 可选 | `Job` | 启动桌面选区界面，事件返回 capture-id |
| `capture` | `region` | `--region <Region>` | `Capture` | 按桌面坐标截取区域 |
| `capture` | `cancel` | `--capture-id <id>` | `Ack` | 取消截图交互 |
| `capture` | `save` | `--capture-id <id>`<br>`--output <path>` | `Asset` | 保存截图 |
| `capture` | `copy` | `--capture-id <id>` | `Ack` | 复制截图到系统剪贴板 |
| `capture` | `ocr` | `--capture-id <id>` | `Job` | 提取截图文字 |
| `capture` | `pin` | `--capture-id <id>` | `Pin` | 将截图贴在桌面 |
| `capture` | `pin-visibility` | `--pin-id <id>` 可选<br>`--visible <bool>` | `Ack` | 显示或隐藏单张或全部贴图 |
| `capture` | `color` | `--capture-id <id>`<br>`--x <uint>`<br>`--y <uint>`<br>`--format <{hex/rgb}>` 默认 `hex`<br>`--copy <bool>` 默认 `false` | `Color` | 读取选区内坐标的色值，可复制 |
| `speech` | `models` | 无 | `SpeechModel[]` | 查看本地模型状态 |
| `speech` | `model-download` | `--model-id <id>` | `Job` | 下载或重试下载识别模型 |
| `speech` | `model-prepare` | `--model-id <id>` | `Job` | 准备识别模型 |
| `speech` | `microphones` | 无 | `Microphone[]` | 列出输入设备 |
| `speech` | `transcribe` | `--path <path>`<br>`--model-id <id>` 可选<br>`--language <str>` 可选 | `Job` | 转写本地音频文件 |
| `speech` | `record-start` | `--window-id <id>`<br>`--microphone-id <id>` 可选<br>`--model-id <id>` 可选<br>`--insert <bool>` 默认 `false` | `Job` | 开始录音，返回 recording-id，可向当前输入目标插入结果 |
| `speech` | `record-stop` | `--recording-id <id>` | `Job` | 结束录音并开始识别，可用任务接口取消 |
| `settings` | `get` | `--section <{appearance/debug/browser/terminal/git/codex/speech/android/sync/layout}>`<br>`--project-id <id>` 或 `--repo <path>`，仅 Git 章节使用 | `Settings` | 读取章节设置，Git 章节需指定项目 ID 或仓库目录之一 |
| `settings` | `options` | `--section <{appearance}>` | `SettingOption[]` | 列出可用主题及其 ID |
| `settings` | `set` | `--section <{appearance/debug/browser/terminal/git/codex/speech/android/sync/layout}>`<br>`--project-id <id>` 或 `--repo <path>`，仅 Git 章节使用<br>`--values <SettingsPatch>` | `Settings` | 更新章节字段，Git 章节需指定项目 ID 或仓库目录之一 |
| `software` | `list` | `--query <str>` 可选<br>`--refresh <bool>` 默认 `false` | `Software[]` | 查看本机软件与依赖状态 |
| `software` | `search` | `--query <str>`<br>`--source <str>` 可选 | `Software[]` | 通过 WinGet 搜索 |
| `software` | `source-status` | 无 | `SoftwareSource[]` | 查看 WinGet 来源状态 |
| `software` | `source-remove` | `--source <str>` | `Ack` | 移除指定来源 |
| `software` | `install` | `--package-id <str>`<br>`--source <str>` 可选 | `Job` | 安装指定软件 |
| `software` | `uninstall` | `--package-id <str>`<br>`--source <str>` 可选 | `Job` | 卸载指定软件 |

## 绑定网页的 Codex 浏览器能力

| 模块 | 操作 | 参数 | 返回 | 行为 |
| --- | --- | --- | --- | --- |
| `browser` | `bound-list` | `--binding-id <id>` | `BrowserPage[]` | 查看指定 Codex 会话绑定的网页 |
| `browser` | `bound-navigate` | `--binding-id <id>`<br>`--type <{url/reload}>` 默认 `url`<br>`--url <url>` 可选 | `BrowserPage` | 打开地址或刷新，type=url 时需要 url |
| `browser` | `bound-snapshot` | `--binding-id <id>` | `BrowserSnapshot` | 读取绑定页 HTML |
| `browser` | `bound-screenshot` | `--binding-id <id>` | `Asset` | 截取绑定页画面 |
| `browser` | `bound-evaluate` | `--binding-id <id>`<br>`--expression <str>` | `BrowserEval` | 执行调用者提供的页面表达式 |
| `browser` | `bound-requests` | `--binding-id <id>` | `BrowserRequest[]` | 列出连接建立后该页面的请求 |
| `browser` | `bound-request` | `--binding-id <id>`<br>`--request-id <id>` | `BrowserRequest` | 读取该页面内指定请求与响应 |

## 对象参数

字段使用 camelCase。表内 `?` 表示可省略，`[]` 表示数组。除显式声明可为 `null` 的字段外，省略字段时使用文档默认值或继承当前配置。

| 类型 | 字段和约束 |
| --- | --- |
| `SiteInput` | `id?:id, categoryId?:id, title?:str, url?:url, description?:str, icon?:AssetRef, proxy?:bool`。创建站点时必填 title 和 url，更新时传 id 和修改字段。浏览器收藏可沿用当前页标题与地址。 |
| `TreeEdit` | `op:{add/update/move/delete}, nodeId?:id, parentId?:id, index?:uint, text?:str, note?:str`。add 需 text，update/move/delete 需 nodeId，move 或 add 省略 parentId 时作用于根层，delete 删除子树。 |
| `TabKind` | navigation、music、video、chat、android、browser、file 或 settings。 |
| `TextEncoding`，`LineEnding` | TextEncoding 为 utf8、utf8Bom、utf16Le、utf16Be、utf16LeNoBom、utf16BeNoBom 或 gb18030。LineEnding 为 LF、CRLF 或 CR。 |
| `TextRange` | `start:{line:uint,column:uint}, end:{line:uint,column:uint}`。行、列从 1 开始，列按 UTF-16 代码单元计数，结束位置为开区间。 |
| `RowChange` | `op:{insert/update/delete}, key?:object, values?:object`。update/delete 需 key，insert/update 需 values。key 为稳定行键的列名和值，values 为列名到字符串、整数、实数或 null 的映射。 |
| `HttpRequest` | `url:url, method:str, headers?:Header[], body?:HttpBody, timeoutMs?:uint`。Header 为 `{name:str,value:str}`。HttpBody 为 `{type:"text",text:str}`、`{type:"file",path:path}` 或 `{type:"multipart",parts:[{name:str,text?:str,path?:path,contentType?:str}]}`。每个 part 的 text 和 path 二选一。 |
| `Extraction` | `mode:{base64/sse/ndjson}, field:str, event?:str, templateId?:id, output?:path`。field 是 JSON Pointer，event 只用于 SSE，output 可用于将提取内容写入文件。 |
| `TerminalToolInput` | `id?:id, name:str, command?:str, args?:str[], cwd?:path`。省略 id 创建，更新时传已有 id。省略 command 使用系统默认 Shell。 |
| `AndroidInput` | `type:{tap/swipe/text/key}, x?:ratio, y?:ratio, endX?:ratio, endY?:ratio, durationMs?:uint, text?:str, key?:str`。tap 需 x、y，swipe 另需 endX、endY，text 需 text，key 需 key。坐标相对有效画面，key 可传 back、home、recents 或支持的按键标识。 |
| `AssetRef` | `path` 或 `assetId` 二选一，形如 `{"path":"C:/Media/cover.png"}` 或 `{"assetId":"img_1"}`。 |
| `Region` | `x:int, y:int, width:uint, height:uint`。物理像素，原点为虚拟桌面坐标原点，多显示器时允许 x、y 为负。宽高大于 0。 |
| `SettingsPatch` | 提交所选章节中需要变更的字段。外观 `appearance` 使用 `themeId:id`，可用值由 settings 的 options 操作返回。调试 `debug` 使用 `target:{off/desktop/browser}`，用于统一保存互斥的 F12 行为。浏览器 `downloadThreads:uint`。终端 `historySuggestions:bool` 与工具接口。Git `remoteUrl:url, credentialRef:str`。使用 projectId 时按项目定位对应仓库，使用 repo 时按仓库目录直接定位。Codex `activeProfileId:id, profiles:CodexProfile[], timeoutMs:uint, timeoutFallback:bool, errorFallback:bool, errorLimit:uint, autoReview:bool, reviewPrompt:str`。语音 `modelId:id, microphoneId:id, language:str, shortcut:str`。安卓 `maxSize:uint, videoTransport:{auto/ipc}, audioRoute:{desktop/phone/both}`。云同步 `scopes:{navigation/logical/graph}[]`。布局 `leftVisible:bool, rightVisible:bool, bottomVisible:bool, bottomWidth:{sidebar/full}`。 |
| `CodexProfile` | `id?:id, name:str, model?:str, reasoningEffort?:str, apiUrl?:url, apiKeyRef?:str`。profiles 数组保持调用方提供的顺序，供备用组依次尝试。 |

## 返回值字段

下表定义接口返回的基本字段。对象可按操作增加业务字段，客户端按名称读取。URL、路径、ID 和内容版本均以字符串传递。

| 类型 | 字段 |
| --- | --- |
| `Ack`，`Batch` | Ack 为 `{applied:bool}`。Batch 为 `{operationId?:id,items:[{path:path,destination?:path,ok:bool,error?:Error}]}`。 |
| `Page<T>`，`Event` | 游标分页为 `{items:T[],nextCursor:id\|null}`，音乐在线搜索使用 `{items:Track[],nextPage:uint\|null}`。Event 为 `{seq:uint,type:str,time:str,data:object}`，输出事件的 data.text 为文本，进度事件的 data 含阶段和进度。 |
| `Job` | `{id,state,phase?,progress?,result?,error?,createdAt,updatedAt}`。state 为 queued、running、succeeded、failed 或 canceled。progress 可含 percent、receivedBytes、totalBytes 和 estimated。result 随操作返回数据，如导入的 Batch、下载的 Track/Video、转换的 Asset、查询的 Page 或生成的 Conversation。 |
| `Window`，`Tab`，`Panel`，`Project` | Window `{id,projectId?,activeTabId?}`。Tab `{id,windowId,kind,title,pane,active,url?,path?}`。Panel `{windowId,panel,visible,width?,sizePx?}`。Project `{id,root,kind,windowId?,revision?}`，kind 为 local、snapshot 或 sftp。 |
| `Track`，`Playlist`，`Video` | Track `{id,title,artist,album,durationMs?,path?,coverPath?,downloaded}`。Playlist `{id,name,tracks:[{trackId,title?,missing}]}`，数组顺序即歌单顺序。Video `{id,name,path,sizeBytes,coverPath?}`。 |
| `PlaylistCollection`，`MusicCollectionItem` | PlaylistCollection `{jobId,playlist:Playlist,items:MusicCollectionItem[]}`。MusicCollectionItem `{query,onlineTrackId,localTrackId,title,artist,reused:bool}`。items 与输入搜索词一一对应，reused 表示复用了本地曲目。 |
| `Player`，`Lyrics`，`Range`，`VideoTools` | Player `{tabId,mediaId?,playing,positionMs,durationMs?,volume,muted,mode?,display?}`。Lyrics `{available,text?,lines:[{positionMs,text}]}`。Range `{available,startMs?,endMs?}`。VideoTools `{ytDlpAvailable,ffmpegAvailable,ytDlpPath?}`。 |
| `Category`，`Site`，`Engine`，`SearchLink` | Category `{id,name,kind,entries?:[{path,missing}]}`。Site `{id,categoryId,title,url,description?,icon?,proxy,editable}`。Engine `{id,searchType,name}`。SearchLink `{engineId,url,tabId?}`。 |
| `Extension`，`Download`，`PasswordStats`，`Account`，`SyncStatus` | Extension `{id,name,version?,views}`。Download `{id,name,path?,state,receivedBytes?,totalBytes?}`。PasswordStats `{sites,entries}`。Account `{id,username,domain}`。SyncStatus `{provider?,repository?,scopes,state,lastSyncAt?,error?}`。 |
| `FileEntry`，`FileContent`，`Link`，`Links`，`Version` | FileEntry `{path,name,kind,sizeBytes?,modifiedAt?,matches?:[{range,snippet}]}`。FileContent `{path,format,content?,version?,sizeBytes?,encoding?,lineEnding?}`。混合换行的文本可省略 lineEnding。Link `{path,label?,range?}`。Links `{outgoing:Link[],incoming:Link[]}`。Version `{id,time,version?}`。 |
| `Diff`，`EditorConflict`，`Tree` | Diff `{paths?,oldVersion?,newVersion?,hunks?,beforeAsset?,afterAsset?}`，每个 hunk 含起始行与带 kind 的文本行。EditorConflict `{path,base?,ours?,theirs?,diff?}`，版本内容采用 FileContent。Tree `{path,version?,nodes:[{id,parentId?,text,note?,path?,range?,sameNameCount?}]}`。 |
| `Asset`，`Rendered`，`Preview`，`DocumentView` | Asset `{id?,path?,url?,mimeType?,sizeBytes?}`。Rendered `{html,assets:Asset[]}`。Preview `{id,url,root}`。DocumentView `{tabId,page,pageCount,zoom,fitWidth}`。 |
| `Sheet`，`SheetRows`，`Database`，`Table`，`Rows` | Sheet `{name,rowCount?,columnCount?}`。SheetRows `{sheet,offset,rows,total?}`。Database `{id,path,readOnly}`。Table `{name,columns,editable}`。Rows `{columns,rows,total?,affectedRows?,truncated?,version?}`，表格页可返回 rowKeys 供批量更新。 |
| `HttpResponse`，`Extracted`，`HttpTemplate` | HttpResponse `{status,headers,elapsedMs,mimeType?,text?,asset?}`。Extracted `{field,text?,asset?,event?}`。HttpTemplate `{id,name,extract}`。 |
| `Repository`，`GitStatus`，`Commit`，`GitChange` | Repository `{root,branch?,gitAvailable}`。GitStatus `{branch?,ahead?,behind?,changes:GitChange[],conflicts:path[]}`。Commit `{id,parents,message,author?,time}`。GitChange `{path,oldPath?,status,staged}`。 |
| `Terminal`，`TerminalTool`，`HistoryItem` | Terminal `{id,windowId?,cwd,kind,state,bindingId?}`。TerminalTool `{id,name,command?,args?,cwd?}`。HistoryItem `{id,text,lastUsedAt?}`。 |
| `SftpTarget`，`HostKey`，`SftpSession` | SftpTarget `{id,host,port,username,credentialConfigured}`。HostKey `{host,port,algorithm,fingerprint}`。SftpSession `{id,host,port,username,windowId?,state}`。 |
| `AndroidTask`，`AndroidDisplay`，`SettingOption` | AndroidTask `{id,deviceId,packageName,title,displayAvailable,displayId?}`。AndroidDisplay `{id,deviceId,taskId,windowId?,title}`。SettingOption `{id,label}`。 |
| `Device`，`Mirror` | Device `{id,model?,androidVersion?,state,transport?}`。Mirror `{id,deviceId,tabId,state,width?,height?,fullscreen,screenOn?,stayAwake?,audioRoute?}`。 |
| `Conversation`，`RequestSummary`，`RequestDetail` | Conversation `{id,historyId?,name?,messages:[{id,role,content,images?:Asset[]}]}`。RequestSummary `{id,method,url,status?,elapsedMs?,toolContinuationMs?,state}`。RequestDetail 扩展 summary，正文可由明确请求获取，返回 request、response 或文件引用。 |
| `Capture`，`Pin`，`Color` | Capture `{id,region,asset?}`。Pin `{id,captureId,visible}`。Color `{x,y,format,value}`。 |
| `SpeechModel`，`Microphone`，`Settings` | SpeechModel `{id,name,state,path?}`。Microphone `{id,name,isDefault}`。Settings `{section,values}`，秘密字段返回配置状态。Git 章节的 values 可包含 `remoteUrl` 和 `credentialConfigured`。 |
| `Software`，`SoftwareSource` | Software `{id,name,version?,source?,installed}`。SoftwareSource `{name,configured}`。 |
| `BrowserPage`，`BrowserSnapshot`，`BrowserEval`，`BrowserRequest` | BrowserPage `{id,url,title?}`。BrowserSnapshot `{html,url}`。BrowserEval `{value}`，value 为 JSON 值。BrowserRequest `{requestId,url,method,status?,mimeType?,body?}`，body 在读取单条请求时可返回。 |

## 生命周期与错误

- 应用级数据如曲库、歌单、自定义导航、保存的对话与全局设置沿用同一用户配置。项目文件由 projectId 指定工作区，项目相对路径从对应根目录解析，导入与导出可传绝对路径。桌面操作通过 windowId、tabId 或相关会话 ID 定位。窗口或会话关闭后返回 `SESSION_CLOSED`。
- CLI 连接当前用户的本地运行时。仅依赖本地服务的操作可按需启动服务，CLI 退出后服务继续持有任务。窗口、标签、播放器、浏览器、投屏、终端和录音要求相应桌面会话。缺少桌面连接时返回 `DESKTOP_REQUIRED`。已知会话关闭时返回 `SESSION_CLOSED`，未知 ID 返回 `NOT_FOUND`。可通过 desktop 的 list、tab-list 发现窗口和标签，通过 project 的 list 发现已打开的项目。Job ID 在所属运行时存活期间可跨 CLI 进程使用，运行时重启后不保证可继续查询。无窗口作业以运行时账号权限执行。
- CLI 只连接协议版本兼容的运行时。升级后，如需调用桌面操作，请启动新版本的应用。旧运行时的任务 ID 仍需使用兼容版本的 CLI 查询。
- 写入文件或 SQLite 记录时按预期版本检测并发更新，失败返回 `CONFLICT`。歌单创建及条目更新、同步配置更新各自在服务端原子提交。批量导入、复制和传输按条目返回结果，单项失败可单独重试。
- 错误对象使用 `{code,message,details?,retryable?}`。通用代码有 `INVALID_ARGUMENT`、`NOT_FOUND`、`PARTIAL_FAILURE`、`FORBIDDEN`、`CONFLICT`、`DEPENDENCY_MISSING`、`UPSTREAM_ERROR`、`TIMED_OUT`、`CANCELED`、`DESKTOP_REQUIRED` 和 `SESSION_CLOSED`。任务已取消时保留任务 ID 和已完成项。查询分页游标与筛选条件绑定。
- 凭据参数接收本机安全存储引用或 `env:变量名`。HTTP 响应、Codex 日志和密码 CSV 等敏感数据由调用者显式请求，成功结果返回所需内容或输出路径。凭据值不进入通用日志或诊断事件。
- 当前载体与实现位置可从 [Tauri 命令注册](src-tauri/src/lib.rs)、[前端 API](src/utils/api.ts) 和 [功能文档](docs/features) 追溯。

## 接入新模块

在操作表注册模块和操作，登记字段、默认值、参数约束、返回类型和执行方式。普通操作和后台任务提供各自的 Rust 处理函数。需要 WebView 状态的操作在 [App](src/App.tsx) 注册模块处理函数，并使用同一个 [桌面请求入口](src/utils/desktopCli.ts)。[操作表](src-tauri/src/cli/operations.rs)

调用方文件路径使用 `Path` 或 `Paths`，在输入绑定后按调用目录解析。项目相对路径由对应业务处理函数根据项目根目录解析。需要桌面会话的条件如果取决于批次绑定字段，应在预检时检查该字段是否有绑定。返回逐项结果的操作登记 `items` 所在的 JSON Pointer，例如 `/items` 或 `/result/items`。[字段和执行方式](src-tauri/src/cli/operations.rs)
