# NexusDesk CLI 使用说明

## 支持范围

NexusDesk 采用 `nexusdesk` CLI 作为脚本和工具的对外调用入口。当前支持 `music`、`video` 和 `speech`，后台任务通过配套的 `job` 接口查询、等待或取消。播放器、音乐在线搜索与批量收藏、视频下载使用桌面会话。其余已实现的操作可按需启动本地运行时，任务 ID 可跨调用使用，在所属运行时退出后失效。

版本记录见 [更新记录](content/docs/changelog/index.md)。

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

- `--stdin-bind 'trackId=/data/items/0/id'` 从标准输入读取一个 JSON 值，按指针取值并绑定到下游同名请求字段。多条绑定从同一个输入取值。映射按第一个 `=` 分隔，右侧为空时绑定整个输入，例如 `--stdin-bind 'trackId='`。
- 绑定保留 JSON 类型，数组或对象可直接绑定到类型匹配的字段。输入字符串中的空格、换行和前导 `--` 按数据处理。需要筛选列表或组合多个来源时，可用 PowerShell 或 jq 生成请求对象。
- `--stdin-bind` 可与具名选项及 `--request-file` 合用，与 `--stdin-json` 互斥。重复写入同一字段、JSON 重复键、空输入、无效 JSON、多个顶层值、未知字段、无效指针、目标缺失、数组越界、类型不符及必填字段缺失均在执行业务前返回 `INVALID_ARGUMENT`。显式 `null` 按目标字段的可空规则校验。

## 同模块批量执行

`music` 和 `video` 支持批次，通过 `--action batch` 接收一个包含非空 `steps` 数组的请求对象。步骤形如 `{id:str,action:str,args:object,bind?:object}`。步骤 ID 在批次内唯一且区分大小写。action 使用当前模块的单步操作名。args 使用该操作的请求字段。bind 的键是当前步骤的目标字段，值为 `{step:str,pointer:str}`，从已完成的前序步骤中按 JSON Pointer 直接读取该步骤的返回值，例如 `/id`。空指针读取整个值。

- 批次开始前校验步骤结构、操作名、字段、绑定来源和指针语法，禁止嵌套批次或引用后续步骤。涉及绑定值的参数约束在该步骤执行前用实际值校验。args 与 bind 不得写入同一字段。
- 步骤按序执行。返回值含逐项失败的操作视为该步骤失败，已完成的单项结果仍可检查。首个失败后停止后续步骤，并沿用失败操作的错误码与退出码。逐项操作仅返回 Batch 时，批次使用 `PARTIAL_FAILURE` 和退出码 1。`error.details` 保留原操作的错误详情，并附带 `completedSteps`、`failedStepId` 和已产生的 `failedStepData`。批次本身没有跨步骤事务，每步沿用该操作的原子性规则。
- 返回 `Job` 的步骤默认在任务获接受后完成该步骤，可绑定 `/id`。后续依赖任务业务结果时，在该步骤的 args 内设置 `waitMs`，并从 `/result` 取值。成功时返回 `{steps:[{id,data}]}`，顺序与请求一致。
- 能用单一业务操作完成的请求可直接提交，例如创建歌单时携带初始曲目。输出选项 `--json` 和 `--select` 只作用于整个批次。
- 批次中的任一步需要桌面会话时，整个批次连接同一个桌面运行时。批次开始前检查执行目标，缺少桌面运行时会在任何步骤执行前返回 `DESKTOP_REQUIRED`。

## PowerShell 示例

曲库中已有曲目时，可以把第一首曲目的 ID 交给封面查询。

```powershell
& $env:NEXUSDESK_CLI music --action library --limit 1 --json |
    & $env:NEXUSDESK_CLI music --action cover --stdin-bind 'trackId=/data/items/0/id' --json |
    ForEach-Object { $_ }
```

PowerShell 会启动管道下游。上游失败时标准输出为空，显式读取管道的下游在输入校验阶段退出。管道结束后的 `$LASTEXITCODE` 只反映最后一个原生命令。需要确认每步退出码时，分步保存结果。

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

## 语音转写

`speech --action transcribe` 使用 FFmpeg 解码本地音频或视频的第一条音轨，再用 SenseVoice 在本地识别。完整版自带 FFmpeg；其他版本需安装 FFmpeg。模型缺失时下载与桌面听写相同的模型，模型就绪后可离线转写。

| 参数 | 含义 |
| --- | --- |
| `--path <path>` | 本地音频或视频文件，必填 |
| `--language <auto/zh/en/ja/ko/yue>` | 识别语言，默认 `auto` |
| `--output <path>` | 可选，写入无 BOM 的 UTF-8 文本。父目录需存在，已有文件返回 `CONFLICT` |
| `--filter-noise <bool>` | 跳过低音量片段并过滤已知杂音标记，默认 `true` |

```powershell
$job = & $env:NEXUSDESK_CLI speech --action transcribe --path '.\访谈.mp4' --language zh --output '.\访谈.txt' --json | ForEach-Object { $_ } | ConvertFrom-Json
& $env:NEXUSDESK_CLI job --action wait --job-id $job.data.id --wait-ms 10000 --json | ForEach-Object { $_ }
```

任务成功后，`data.result` 包含 `text`、`path`、`outputPath`、`durationMs` 和 `model`。省略 `--output` 时，`outputPath` 为 `null`。文件缺少音轨或音轨未产出采样时返回 `NO_AUDIO`，音频解码失败时返回 `DECODE_FAILED`。有音频但未识别出文字时返回空文本。转写进度以 `processedMs` 表示已处理的音频长度。等待超时后可使用原任务 ID 继续等待。取消任务可使用 `job --action cancel`。

## 返回值字段

下表定义接口返回的基本字段。对象可按操作增加业务字段，客户端按名称读取。URL、路径、ID 和内容版本均以字符串传递。

| 类型 | 字段 |
| --- | --- |
| `Ack`，`Batch` | Ack 为 `{applied:bool}`。Batch 为 `{operationId?:id,items:[{path:path,destination?:path,ok:bool,error?:Error}]}`。 |
| `Page<T>`，`Event` | 游标分页为 `{items:T[],nextCursor:id\|null}`，音乐在线搜索使用 `{items:Track[],nextPage:uint\|null}`。Event 为 `{seq:uint,type:str,time:str,data:object}`，输出事件的 data.text 为文本，进度事件的 data 含阶段和进度。 |
| `Job` | `{id,state,phase?,progress?,result?,error?,createdAt,updatedAt}`。state 为 queued、running、succeeded、failed 或 canceled。progress 可含 percent、receivedBytes、totalBytes 和 estimated。result 随操作返回数据，如导入的 Batch、下载的 Track/Video，以及转换后文件的路径。 |
| `Track`，`Playlist`，`Video` | Track `{id,title,artist,album,durationMs?,path?,coverPath?,downloaded}`。Playlist `{id,name,tracks:[{trackId,title?,missing}]}`，数组顺序即歌单顺序。Video `{id,name,path,sizeBytes,coverPath?}`。 |
| `PlaylistCollection`，`MusicCollectionItem` | PlaylistCollection `{jobId,playlist:Playlist,items:MusicCollectionItem[]}`。MusicCollectionItem `{query,onlineTrackId,localTrackId,title,artist,reused:bool}`。items 与输入搜索词一一对应，reused 表示复用了本地曲目。 |
| `Player`，`Lyrics`，`Range`，`VideoTools` | Player `{tabId,mediaId?,playing,positionMs,durationMs?,volume,muted,mode?,display?}`。Lyrics `{available,text?,lines:[{positionMs,text}]}`。Range `{available,startMs?,endMs?}`。VideoTools `{ytDlpAvailable,ffmpegAvailable,ytDlpPath?}`。 |
| `Asset` | `{id?,path?,url?,mimeType?,sizeBytes?}`。 |

## 生命周期与错误

- 曲库、歌单和视频库沿用桌面应用的用户配置。导入文件可使用绝对路径。播放器操作通过 `tabId` 定位标签。
- CLI 连接当前用户的本地运行时。仅依赖本地服务的操作可按需启动服务，CLI 退出后服务继续持有任务。播放器、音乐在线搜索、音乐批量收藏和视频下载需要桌面会话。缺少桌面连接时返回 `DESKTOP_REQUIRED`，会话关闭时返回 `SESSION_CLOSED`。可通过对应模块的 `player-list` 查找播放器标签。Job ID 在所属运行时存活期间可跨 CLI 进程使用，运行时重启后不保证可继续查询。
- CLI 只连接协议版本兼容的运行时。升级后，如需调用桌面操作，请启动新版本的应用。旧运行时的任务 ID 仍需使用兼容版本的 CLI 查询。
- 歌单创建和条目更新各自在服务端原子提交。批量导入按条目返回结果，单项失败可单独重试。
- 错误对象使用 `{code,message,details?,retryable?}`。通用代码有 `INVALID_ARGUMENT`、`NOT_FOUND`、`PARTIAL_FAILURE`、`FORBIDDEN`、`CONFLICT`、`DEPENDENCY_MISSING`、`UPSTREAM_ERROR`、`TIMED_OUT`、`CANCELED`、`DESKTOP_REQUIRED` 和 `SESSION_CLOSED`。任务已取消时保留任务 ID 和已完成项。查询分页游标与筛选条件绑定。
- CLI 模块、操作和参数定义见 [操作表](src-tauri/src/cli/operations.rs)。
